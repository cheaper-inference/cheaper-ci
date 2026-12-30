import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { privateDirectory } from './snapshot.js';
import { restoreBuildCache } from './build-cache.js';

async function writable(path) {
  const items = await readdir(path, { withFileTypes: true });
  for (const entry of items) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) await writable(file);
    if (entry.isFile()) await chmod(file, (await lstat(file)).mode & 0o111 ? 0o700 : 0o600);
  }
}

function environment(base, cache, extra = {}) {
  const env = Object.create(null);
  for (const [name, value] of Object.entries(extra)) {
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) ||
      typeof value !== 'string' ||
      value.includes('\0') ||
      /^(?:PATH$|HOME$|TMPDIR$|TEMP$|TMP$|ENV$|BASH_ENV$|NODE_OPTIONS$|NODE_PATH$|NPM_CONFIG_|LD_|DYLD_|GIT_|XDG_)/i.test(
        name,
      )
    ) {
      throw new Error('Invalid or reserved job environment variable.');
    }
    env[name] = value;
  }
  const home = join(base, 'home'),
    temp = join(base, 'tmp');
  return Object.assign(env, {
    PATH: [
      dirname(process.execPath),
      '/usr/bin',
      '/bin',
      '/usr/sbin',
      '/sbin',
      '/usr/local/bin',
      ...(process.platform === 'darwin' ? ['/opt/homebrew/bin'] : []),
    ].join(':'),
    CI: 'true',
    LANG: 'en_US.UTF-8',
    HOME: home,
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    GIT_CEILING_DIRECTORIES: base,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    npm_config_cache: cache ?? join(home, '.npm'),
    npm_config_userconfig: join(home, '.npmrc'),
    npm_config_globalconfig: join(home, '.npm-globalrc'),
  });
}

function send(pid, signal) {
  try {
    return process.kill(-pid, signal);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function terminate(pid) {
  if (!pid || !send(pid, 'SIGTERM')) return;
  for (let i = 0; i < 10; i++) {
    await delay(50);
    if (!send(pid, 0)) return;
  }
  send(pid, 'SIGKILL');
}

async function step([command, ...args], cwd, env, signal, onLog) {
  const child = spawn(command, args, {
    cwd,
    env,
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stopping, logError;
  const stop = () => (stopping ??= terminate(child.pid));
  const finished = new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: error.code === 'ENOENT' ? 127 : 126, missing: true }));
    child.once('exit', (code, signal) => resolve(signal ? { code: 1, signal } : { code }));
  });
  const logs = Promise.all(
    ['stdout', 'stderr'].map(async (stream) => {
      for await (const chunk of child[stream]) await onLog(stream, chunk);
    }),
  ).catch((error) => {
    logError = error;
    stop();
  });
  signal.addEventListener('abort', stop, { once: true });
  try {
    const outcome = await finished;
    // Clean up ordinary background processes even if their parent already
    // exited while they were keeping its stdout/stderr pipes open.
    await stop();
    const limit = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, 1000);
    try {
      await logs;
    } finally {
      clearTimeout(limit);
    }
    if (logError) throw logError;
    if (outcome.missing) {
      await onLog('stderr', Buffer.from('Could not start the job command. Check PATH and permissions.\n'));
      return { code: outcome.code };
    }
    return outcome;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

// A fresh copy protects the original checkout from ordinary build artifacts.
// Trusted processes still have the host user's permissions and network access.
export async function executeLocal({
  snapshot,
  directory,
  job,
  signal,
  cacheDirectory,
  buildCacheDirectory,
  buildCachePaths,
  onLog = () => {},
}) {
  const seconds = job?.timeoutSeconds ?? 1800;
  if (
    !Number.isFinite(seconds) ||
    seconds <= 0 ||
    seconds > 86400 ||
    !Array.isArray(job?.steps) ||
    !job.steps.length ||
    job.steps.some(
      (args) =>
        !Array.isArray(args) ||
        !args[0] ||
        args.some((arg) => typeof arg !== 'string' || arg.includes('\0')),
    )
  ) {
    throw new Error('Expected command argument arrays and a positive timeout of at most one day.');
  }
  const cancelled = { code: 130, signal: 'SIGTERM' };
  if (signal?.aborted) return cancelled;
  const source = await realpath(typeof snapshot === 'string' ? snapshot : snapshot.path);
  const root = await privateDirectory(directory);
  if (root === source || root.startsWith(source + sep))
    throw new Error('Keep job directories outside the snapshot.');
  const cache = cacheDirectory ? await privateDirectory(cacheDirectory) : null;
  const base = await mkdtemp(join(root, 'job-'));
  try {
    const work = join(base, 'work');
    const env = environment(base, cache, job.env);
    await mkdir(env.HOME, { mode: 0o700 });
    await mkdir(env.TMPDIR, { mode: 0o700 });
    await cp(source, work, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    await writable(work);
    const save = await restoreBuildCache(work, buildCacheDirectory, buildCachePaths);
    const timeout = AbortSignal.timeout(Math.ceil(seconds * 1000));
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    for (const args of job.steps) {
      if (signal?.aborted) return cancelled;
      if (timeout.aborted) return { code: 124, timedOut: true };
      const result = await step(args, work, env, stop, onLog);
      if (signal?.aborted) return cancelled;
      if (timeout.aborted) return { code: 124, timedOut: true };
      if (result.code !== 0) return result;
    }
    await save();
    return { code: 0 };
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
  }
}
