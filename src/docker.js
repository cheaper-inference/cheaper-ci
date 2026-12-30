import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { RUNNER_VERSION } from './runner-install.js';

const pack = promisify(execFile);
const nodeImage = 'node:22-bookworm';
const runnerImage = 'ghcr.io/actions/actions-runner:' + RUNNER_VERSION;
const docker = ['/usr/bin/docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker', join(homedir(), '.docker/bin/docker')].find(existsSync);
const bounded = (signal, ms) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
const problem = message => Object.assign(new Error(message), { publicMessage: message });

export function validateSshHost(host) {
  if (typeof host !== 'string' || host.length > 253 ||
      !host.split('.').every(part => /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/i.test(part))) {
    throw new Error('Expected an SSH host or config alias. Configure the user and port in ~/.ssh/config.');
  }
  return host;
}

// Docker launches "ssh" from PATH for its ssh:// connection helper. Supply
// only our wrapper on PATH. If the wrapper cannot run, fail closed.
const ssh = `#!/bin/sh
exec /usr/bin/ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o UpdateHostKeys=no -o ForwardAgent=no -o ClearAllForwardings=yes -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=3 "$@"
`;

async function client({ sshHost, launch = spawn }, use) {
  const host = 'ssh://' + validateSshHost(sshHost);
  if (!docker && launch === spawn) throw problem('Install the Docker CLI on the controller.');
  const scratch = await mkdtemp('/tmp/cheaper-ci-ssh-');
  try {
    await writeFile(join(scratch, 'ssh'), ssh, { flag: 'wx', mode: 0o700 });
    const env = { PATH: scratch, DOCKER_CONFIG: scratch, HOME: homedir() };
    if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
    return await use(async (args, { signal, input, onLog, capture } = {}) => {
      signal.throwIfAborted();
      const proc = launch(docker, ['-H', host, ...args], {
        cwd: scratch, shell: false, detached: true, env,
        stdio: [input ? 'pipe' : 'ignore', capture || onLog ? 'pipe' : 'ignore', onLog ? 'pipe' : 'ignore'],
      });
      const kill = () => {
        if (!proc.pid) return;
        try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* process already gone */ }
      };
      const exit = new Promise((resolve, reject) => {
        proc.once('error', reject);
        proc.once('close', code => resolve(code));
      });
      let stdout = '';
      async function read(key) {
        if (!proc[key]) return;
        for await (const chunk of proc[key]) {
          if (onLog) await onLog(key, chunk);
          else if (capture && stdout.length < 4096) stdout += chunk.toString().slice(0, 4096);
        }
      }
      signal.addEventListener('abort', kill, { once: true });
      if (signal.aborted) kill();
      try {
        const [code] = await Promise.all([
          exit, read('stdout'), read('stderr'), input && pipeline(input, proc.stdin),
        ]);
        signal.throwIfAborted();
        if (code === null) throw new Error('Docker CLI interrupted.');
        return { code, stdout: stdout.trim() };
      } catch (error) {
        kill();
        await exit.catch(() => {});
        throw error;
      } finally {
        signal.removeEventListener('abort', kill);
      }
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function compatible(call, signal) {
  const result = await call(['version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'], {
    signal: bounded(signal, 4500), capture: true,
  });
  return result.code === 0 && /^linux\/(amd64|x86_64)$/.test(result.stdout);
}

export async function probeDocker(options) {
  if (options.signal?.aborted) return false;
  try {
    return await client(options, call => compatible(call, options.signal));
  } catch {
    return false;
  }
}

async function remove(call, name) {
  const signal = AbortSignal.timeout(8000);
  try {
    const result = await call(['rm', '--force', name], { signal });
    if (result.code === 0) return;
    // The host-side expiry may already have removed this container.
    const check = await call(['ps', '--all', '--filter', 'name=^/' + name + '$', '--format', '{{.ID}}'], {
      signal, capture: true,
    });
    if (!check.code && !check.stdout) return;
  } catch { /* report only the generated identifier */ }
  throw problem('Could not confirm Docker cleanup. Check container ' + name + ' on the selected host.');
}

async function container(options, image, user, seconds, execute) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) throw new Error('Invalid Docker timeout.');
  if (options.signal?.aborted) return { code: 130 };
  const signal = bounded(options.signal, seconds * 1000);
  const name = 'cheaper-ci-' + randomUUID();
  let stage = 'checking the SSH connection and Linux x86_64 engine';
  return client(options, async call => {
    let attempted = false;
    try {
      if (!await compatible(call, signal)) throw new Error();
      stage = 'starting the temporary container';
      attempted = true;
      // The independent sleep process expires the whole container even if
      // the controller disconnects while an exec session is still running.
      const started = await call([
        'run', '--detach', '--rm', '--init', '--name', name, '--platform', 'linux/amd64',
        '--cpus', '2', '--memory', '4g', '--pids-limit', '512', '--user', user,
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--entrypoint', '/bin/sleep',
        image, String(seconds),
      ], { signal });
      if (started.code) throw new Error();
      stage = 'executing the job';
      const code = await execute(call, name, signal);
      return { code };
    } catch {
      if (options.signal?.aborted) return { code: 130 };
      if (signal.aborted) return { code: 124, timedOut: true };
      throw problem('Docker failed while ' + stage + '. Check the host and image availability.');
    } finally {
      if (attempted) await remove(call, name);
    }
  });
}

// Supply the plan over stdin. Neither user arguments nor environment values
// are interpolated into a shell, the Docker CLI arguments or container config.
const runSteps = `
const job = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const env = { ...job.env, HOME:'/home/node', PATH:process.env.PATH, CI:'true' };
for (const [cmd, ...args] of job.steps) {
  const p = require('node:child_process').spawnSync(cmd, args, {env, shell:false, stdio:['ignore','inherit','inherit']});
  if (p.status !== 0) process.exit(p.status ?? (p.error?.code === 'ENOENT' ? 127 : 1));
}
`;

export async function executeDocker(options) {
  const { sshHost, job, snapshot, directory, signal, onLog = () => {} } = options;
  validateSshHost(sshHost);
  if (signal?.aborted) return { code: 130 };
  const reserved = /^(?:PATH|HOME|ENV|BASH_ENV|NODE_OPTIONS|NODE_PATH|(?:LD|DYLD|GITHUB|GH|SSH|DOCKER|CHEAPER_CI|MODAL|AWS|RUNNER)_.*|(?:.*_)?(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY))$/i;
  for (const [name, value] of Object.entries(job.env ?? {})) {
    if (!/^[a-z_][a-z0-9_]*$/i.test(name) || reserved.test(name) ||
        typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('Invalid Docker job environment.');
  }
  const archive = join(directory, 'docker-' + randomUUID() + '.tgz');
  try {
    await pack('/usr/bin/tar', ['-czf', archive, '-C', snapshot.path, '.'], {
      env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' }, timeout: 60000, signal,
    }).catch(() => { if (!signal?.aborted) throw problem('Could not prepare the Docker snapshot.'); });
    if (signal?.aborted) return { code: 130 };
    if ((await stat(archive)).size > 200 * 1024 * 1024) throw problem('Snapshot exceeds the 200 MiB compressed upload limit.');
    return await container(options, nodeImage, 'node', job.timeoutSeconds, async (call, name, running) => {
      const work = '/tmp/cheaper-ci-job';
      const setup = 'mkdir -m 700 /tmp/cheaper-ci-job && cd /tmp/cheaper-ci-job && tar -xzf - --no-same-owner && chmod -R u+w .';
      const upload = await call(['exec', '-i', name, '/bin/sh', '-ec', setup], {
        signal: running, input: createReadStream(archive),
      });
      if (upload.code) throw new Error('Docker upload failed.');
      const plan = JSON.stringify({ steps: job.steps, env: job.env ?? {} });
      const result = await call(['exec', '-i', '-w', work, name, 'node', '-e', runSteps], {
        signal: running, input: [Buffer.from(plan)], onLog,
      });
      return result.code;
    });
  } finally {
    await rm(archive, { force: true });
  }
}

export async function executeDockerWorker(options) {
  const { jitConfig, timeoutSeconds } = options;
  if (typeof jitConfig !== 'string' || !/^[a-zA-Z0-9_+/-]+={0,2}$/.test(jitConfig)) {
    throw new Error('Invalid JIT configuration.');
  }
  return container(options, runnerImage, 'runner', timeoutSeconds, async (call, name, signal) => {
    const cmd = 'IFS= read -r ACTIONS_RUNNER_INPUT_JITCONFIG || exit 1; export ACTIONS_RUNNER_INPUT_JITCONFIG; exec ./bin/Runner.Listener run';
    const result = await call(['exec', '-i', '-w', '/home/runner', name, '/bin/bash', '-ec', cmd], {
      signal, input: [Buffer.from(jitConfig + '\n')],
    });
    return result.code;
  });
}
