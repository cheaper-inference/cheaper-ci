import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';

// GitHub release asset digests: https://github.com/actions/runner/releases/tag/v2.339.1
// Refresh the version and all pins together from gh api repos/actions/runner/releases/latest.
export const RUNNER_VERSION = '2.339.1';
const pins = {
  'linux-arm64': 'e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0',
  'linux-x64': '54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f',
  'osx-arm64': '7858ee3f0b31047857e4d2a5ab1858ac57dc585152033cc3c806434376826962',
  'osx-x64': 'f959dbe3ace5e5a606cddbdd3ea71f0fedaffcb9b65e1d1e12732a4282287c35',
};

export function runnerRelease(platform = process.platform, arch = process.arch) {
  const os = platform === 'darwin' ? 'osx' : platform === 'linux' ? 'linux' : null;
  const key = `${os}-${arch}`;
  if (!Object.hasOwn(pins, key))
    throw new Error('Runner installation requires Linux or macOS on x64 or arm64.');
  const name = `actions-runner-${key}-${RUNNER_VERSION}`;
  const url = `https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/${name}.tar.gz`;
  return { name, url, sha256: pins[key] };
}

async function download({ url, sha256 }, path, stop) {
  const timeout = AbortSignal.timeout(240_000);
  const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
  const response = await fetch(url, { credentials: 'omit', signal });
  if (!response.ok || !response.body)
    throw new Error(`GitHub runner download failed (HTTP ${response.status}).`);
  const digest = crypto.createHash('sha256');
  let size = 0;
  await pipeline(
    response.body,
    async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > 160 * 1024 * 1024) throw new Error('Runner download exceeds the size limit.');
        digest.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(path, { flags: 'wx', mode: 0o600 }),
    { signal },
  );
  if (digest.digest('hex') !== sha256)
    throw new Error('GitHub runner SHA-256 mismatch. Download discarded.');
}

async function stat(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// This cache belongs only to the installer. Copy it into a private, disposable
// directory before configuring a runner. Never register the template itself.
async function installed(path, sha256) {
  const dir = await stat(path);
  if (!dir) return false;
  const invalid = new Error(
    `Refusing to use or overwrite an unknown or modified runner directory at ${path}.`,
  );
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o022) throw invalid;
  const stamp = join(path, '.cheaper-ci-sha256');
  if (!(await stat(stamp))?.isFile() || (await readFile(stamp, 'utf8')) !== sha256) throw invalid;
  if (!(await stat(join(path, 'bin')))?.isDirectory()) throw invalid;
  for (const file of ['run.sh', 'config.sh', 'bin/Runner.Listener']) {
    const info = await stat(join(path, file));
    if (!info?.isFile() || !(info.mode & 0o100)) throw invalid;
  }
  for (const file of [
    '.runner',
    '.credentials',
    '.credentials_rsaparams',
    '.env',
    '.path',
    '.service',
    '_work',
    '_diag',
  ]) {
    if (await stat(join(path, file))) throw invalid;
  }
  return true;
}

export async function installRunner({ directory, version = RUNNER_VERSION, signal }) {
  signal?.throwIfAborted();
  if (version !== RUNNER_VERSION && version !== 'v' + RUNNER_VERSION) {
    throw new Error(`Only the pinned GitHub runner version ${RUNNER_VERSION} is supported.`);
  }
  if (typeof directory !== 'string' || !directory.trim())
    throw new Error('Specify a runner cache directory.');
  const release = runnerRelease();
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o022) {
    throw new Error('Choose a runner cache directory you own without group or other write permissions.');
  }

  const target = join(root, release.name);
  const lock = join(root, '.' + release.name + '.installing');
  const deadline = Date.now() + 300_000;
  // mkdir is atomic across processes. Only the owner cleans up its staging area.
  while (!(await installed(target, release.sha256))) {
    signal?.throwIfAborted();
    try {
      await mkdir(lock, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pending = await stat(lock);
      if (!pending) continue;
      if (Date.now() > deadline || !pending.isDirectory()) {
        throw new Error(`Check for an interrupted installation or another installer at ${lock}.`);
      }
      await wait(250, undefined, { signal });
      continue;
    }
    try {
      if (await installed(target, release.sha256)) break;
      const archive = join(lock, 'runner.tar.gz');
      const stage = join(lock, 'runner');
      await download(release, archive, signal);
      await mkdir(stage, { mode: 0o700 });
      await promisify(execFile)('/usr/bin/tar', ['-xzf', archive, '-C', stage], {
        env: { PATH: '/usr/bin:/bin' },
        timeout: 60_000,
        signal,
      });
      await writeFile(join(stage, '.cheaper-ci-sha256'), release.sha256, { flag: 'wx', mode: 0o600 });
      await installed(stage, release.sha256);
      if (!(await installed(target, release.sha256))) await rename(stage, target);
      break;
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }
  return target;
}
