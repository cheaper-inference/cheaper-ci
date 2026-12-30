import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { repository } from './runner-api.js';

const systemPath = '/usr/bin:/bin:/usr/sbin:/sbin';

async function prepare(distribution, directory) {
  const source = await realpath(distribution);
  if (resolve(directory).startsWith(source + sep))
    throw new Error('Keep workspaces outside the runner distribution.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory);
  const parent = await lstat(resolve(directory));
  if (
    !parent.isDirectory() ||
    parent.uid !== process.getuid() ||
    parent.mode & 0o022 ||
    root === source ||
    root.startsWith(source + sep)
  ) {
    throw new Error(
      'Use a worker directory you own outside the runner distribution, without shared write access.',
    );
  }
  const files = await readdir(source);
  const stale = ['.runner', '.credentials', '.credentials_rsaparams', '.env', '.path', '_work', '_diag'];
  if (stale.some((name) => files.includes(name)) || !(await lstat(join(source, 'bin'))).isDirectory()) {
    throw new Error('Expected a clean, unconfigured runner distribution.');
  }
  for (const file of ['run.sh', 'bin/Runner.Listener']) {
    const stat = await lstat(join(source, file));
    if (!stat.isFile() || !(stat.mode & 0o100))
      throw new Error('Missing executable in runner distribution.');
  }
  const workspace = await mkdtemp(join(root, 'worker-'));
  const runner = join(workspace, 'runner'),
    home = join(workspace, 'home'),
    temp = join(workspace, 'tmp');
  try {
    await mkdir(home, { mode: 0o700 });
    await mkdir(temp, { mode: 0o700 });
    await cp(source, runner, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    return { workspace, runner, home, temp };
  } catch (error) {
    await rm(workspace, { recursive: true, force: true });
    throw error;
  }
}

function signalGroup(pid, signal) {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// The official run.sh starts a helper and listener. Give the entire process
// group a short grace period, even when the wrapper itself exits immediately.
async function terminate(pid) {
  if (!signalGroup(pid, 'SIGTERM')) return;
  for (let i = 0; i < 60; i++) {
    await delay(50);
    if (!signalGroup(pid, 0)) return;
  }
  signalGroup(pid, 'SIGKILL');
}

async function launch({ runner, home, temp }, config, direct = false) {
  // Runner.Listener consumes ACTIONS_RUNNER_INPUT_* at startup.
  // Keep the JIT configuration out of command-line arguments and logs.
  let child;
  try {
    child = spawn(join(runner, direct ? 'bin/Runner.Listener' : 'run.sh'), direct ? ['run'] : [], {
      cwd: runner,
      stdio: 'ignore',
      detached: true,
      env: {
        ACTIONS_RUNNER_INPUT_JITCONFIG: config,
        HOME: home,
        TMPDIR: temp,
        PATH: systemPath,
        LANG: 'en_US.UTF-8',
      },
    });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
  } catch {
    throw new Error('Could not launch the GitHub runner. Check executable permissions and platform.');
  }
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  let stopping;
  const stop = () => (stopping ??= terminate(child.pid).then(() => exited));
  // Reap any remaining members as soon as the leader exits. Never signal an
  // old PID when the caller eventually cleans up the registration.
  const done = exited.then(async (result) => {
    await stop();
    return result;
  });
  return { stop, done };
}

async function unregister(request, path, id) {
  try {
    await request('DELETE', path + '/' + id);
  } catch (error) {
    if ((error?.status ?? error?.statusCode) !== 404) {
      throw new Error(
        `Could not deregister GitHub runner ${id}. Check its registration in Actions settings.`,
      );
    }
  }
}

/** Launch a trusted, single-use runner. Fresh directories do not isolate a job from its host. */
export async function startWorker({ repo, name, label, distribution, directory, request, group = 1 }) {
  if (!['darwin', 'linux'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) {
    throw new Error('Runner workers require macOS or Linux on x64 or arm64.');
  }
  repository(repo);
  if (
    ![name, label].every((value) => typeof value === 'string' && /^[\w][\w.-]*$/.test(value)) ||
    typeof request !== 'function' ||
    !Number.isSafeInteger(group) ||
    group < 1 ||
    ![distribution, directory].every((value) => typeof value === 'string' && value.trim())
  ) {
    throw new Error('Invalid worker name, label, group, request or directory.');
  }

  const paths = await prepare(distribution, directory);
  const endpoint = `/repos/${repo}/actions/runners`;
  let id, processHandle, removal;
  async function remove() {
    await processHandle?.stop();
    try {
      if (id) await unregister(request, endpoint, id);
    } finally {
      await rm(paths.workspace, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  const cleanup = () =>
    (removal ??= remove().catch((error) => {
      removal = null;
      throw error;
    }));

  try {
    let response;
    try {
      response = await request('POST', endpoint + '/generate-jitconfig', {
        name,
        runner_group_id: group,
        labels: [label],
        work_folder: '_work',
      });
    } catch {
      throw new Error('GitHub JIT registration failed. Check runner administration access and group.');
    }
    if (
      response?.runner?.name !== name ||
      !Number.isSafeInteger(response.runner.id) ||
      response.runner.id <= 0
    ) {
      throw new Error('GitHub returned an unexpected runner identity. Check Actions settings.');
    }
    id = response.runner.id;
    const labels = response.runner.labels;
    if (
      response.runner.ephemeral === false ||
      (labels !== undefined && (!Array.isArray(labels) || !labels.some((item) => item?.name === label)))
    ) {
      throw new Error('GitHub did not confirm the requested single-use runner label.');
    }
    const config = response.encoded_jit_config;
    if (typeof config !== 'string' || !/^[A-Za-z0-9_+/-]+={0,2}$/.test(config)) {
      throw new Error('GitHub returned an invalid JIT configuration.');
    }
    processHandle = await launch(paths, config);
    return { id, name, label, ...processHandle, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

// Scale-set registrations belong to the listener process. This worker owns
// only its local processes and disposable copy of the verified runner image.
export async function executeRegisteredWorker({
  distribution,
  directory,
  jitConfig,
  signal,
  timeoutSeconds,
}) {
  const paths = await prepare(distribution, directory);
  let child,
    timer,
    timedOut = false;
  const stop = () => child?.stop().catch(() => {});
  try {
    if (signal.aborted) return { code: 130 };
    child = await launch(paths, jitConfig, true);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutSeconds * 1000);
    const result = await child.done;
    return { code: timedOut ? 124 : signal.aborted ? 130 : (result.code ?? 1) };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    try {
      await child?.stop();
    } finally {
      await rm(paths.workspace, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
