import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const jobDir = '/tmp/cheaper-ci-job';
const uploadPath = '/tmp/cheaper-ci-snapshot.tgz';
const uploadLimit = 200 * 1024 * 1024;
const bash = ['/bin/bash', '--noprofile', '--norc', '-ec'];
const checkTemplate = [
  'node -e \'if (process.platform !== "linux" || process.arch !== "x64" || parseInt(process.versions.node) < 22) process.exit(1)\'',
  'command -v tar >/dev/null',
  'mkdir -m 700 ' + jobDir,
].join('\n');
const unpack = [
  'tar -xzf ' + uploadPath + ' -C ' + jobDir,
  'chmod -R u+w ' + jobDir,
  'rm ' + uploadPath,
].join('\n');

const diagnostic = Symbol('local diagnostic');
function problem(message) {
  return Object.assign(new Error(message), { [diagnostic]: true, publicMessage: message });
}

export function validateTemplate(template) {
  if (typeof template !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(template))
    throw problem(
      'Set an E2B template slug with 1–63 letters, digits, underscores or hyphens, starting with a letter or digit.',
    );
  return template;
}

export function requireE2BCredentials() {
  if (!process.env.E2B_API_KEY?.trim()) throw problem('E2B execution requires E2B_API_KEY.');
}

async function createSandbox(template, options) {
  requireE2BCredentials();
  const { Sandbox } = await import('e2b').catch(() => {
    throw problem('E2B execution requires the optional e2b dependency and Node.js 22.19.0 or later.');
  });
  return Sandbox.create(template, { ...options, apiKey: process.env.E2B_API_KEY });
}

async function command(box, cmd, options) {
  try {
    const { exitCode } = await box.commands.run(cmd, { retainOutput: false, ...options });
    if (!Number.isInteger(exitCode)) throw problem('E2B returned no command exit status.');
    return exitCode;
  } catch (error) {
    if (error?.name === 'CommandExitError' && Number.isInteger(error.exitCode) && error.exitCode !== 0)
      return error.exitCode;
    throw error;
  }
}

export async function executeE2B({
  job,
  snapshot,
  directory,
  signal,
  onLog = () => {},
  template,
  connect = createSandbox,
}) {
  if (signal?.aborted) return { code: 130 };
  validateTemplate(template);
  if (!Number.isInteger(job.timeoutSeconds) || job.timeoutSeconds < 1 || job.timeoutSeconds > 86400)
    throw problem('Expected an E2B job timeout of 1 to 86400 seconds.');
  const timeoutMs = job.timeoutSeconds * 1000;
  const archive = join(directory, 'job-' + randomUUID() + '.tgz');
  let box,
    ending,
    active,
    deadline,
    stage = 'packing the source snapshot';

  // kill() returns false if the sandbox is already gone. A rejected request
  // leaves its state unknown. Never reuse an aborted request signal for cleanup.
  function terminate() {
    if (box)
      ending ??= Promise.resolve()
        .then(() => box.kill({ requestTimeoutMs: 10000 }))
        .then(
          (result) => typeof result === 'boolean',
          () => false,
        );
    return ending;
  }

  try {
    await run('/usr/bin/tar', ['-czf', archive, '-C', snapshot.path, '.'], {
      env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' },
      timeout: 60000,
      signal,
    });
    if ((await stat(archive)).size > uploadLimit)
      throw problem('Snapshot exceeds the 200 MiB compressed upload limit.');
    if (signal?.aborted) return { code: 130 };

    // Let a bounded allocation resolve even on cancellation so we get its
    // handle and can kill it. Set a provider lifetime for lost connections.
    stage = 'creating a sandbox';
    box = await connect(template, {
      idempotencyKey: randomUUID(),
      timeoutMs,
      requestTimeoutMs: 30000,
      debug: false,
      lifecycle: { onTimeout: 'kill', autoResume: false },
      network: { allowPublicTraffic: false },
    });
    const end = Date.now() + timeoutMs;
    deadline = AbortSignal.timeout(timeoutMs);
    active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    active.addEventListener('abort', terminate, { once: true });
    function budget() {
      active.throwIfAborted();
      return Math.max(1, end - Date.now());
    }
    const options = () => ({
      shell: bash,
      signal: active,
      timeoutMs: budget(),
      requestTimeoutMs: Math.min(30000, budget()),
    });

    stage = 'checking the template';
    if (await command(box, checkTemplate, options()))
      throw problem('The E2B template needs Linux x64, Node.js 22+, Bash, tar and a writable /tmp.');
    stage = 'uploading the source snapshot';
    const requestTimeoutMs = budget();
    const stream = createReadStream(archive, { end: uploadLimit - 1 });
    try {
      await box.files.write(uploadPath, stream, { useOctetStream: true, signal: active, requestTimeoutMs });
    } finally {
      stream.destroy();
    }
    stage = 'preparing the workspace';
    if (await command(box, unpack, options())) throw problem('Could not unpack the E2B workspace.');

    stage = 'executing a job';
    for (const argv of job.steps) {
      // The SDK appends cmd to shell's argv. Keep only a constant script in
      // bash -c and pass every job argument, including empty strings, as data.
      const code = await command(box, argv.at(-1), {
        ...options(),
        shell: [...bash, 'exec -- "$@"', 'cheaper-ci', ...argv.slice(0, -1)],
        cwd: jobDir,
        envs: { ...job.env, CI: 'true' },
        onStdout: (data) => onLog('stdout', Buffer.from(data)),
        onStderr: (data) => onLog('stderr', Buffer.from(data)),
      });
      active.throwIfAborted();
      if (code !== 0) return { code };
    }
    return { code: 0 };
  } catch (error) {
    if (signal?.aborted) return { code: 130 };
    if (deadline?.aborted || error?.name === 'TimeoutError') return { code: 124, timedOut: true };
    if (error?.[diagnostic]) throw error;
    if (error?.name === 'TemplateError' && stage === 'uploading the source snapshot')
      throw problem('Rebuild the E2B template with envd 0.5.7 or later for streamed uploads.');
    throw problem('E2B failed while ' + stage + '. Check the template and E2B sandbox logs.');
  } finally {
    active?.removeEventListener('abort', terminate);
    const cleaned = await terminate();
    await rm(archive, { force: true });
    if (cleaned === false) throw problem('Could not confirm E2B sandbox teardown. Check the E2B dashboard.');
  }
}
