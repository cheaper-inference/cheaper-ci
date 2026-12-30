import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const reserved = new Set([
  '.git',
  '.svn',
  '.hg',
  '.cheaper-ci',
  'node_modules',
  '.npm',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.vercel',
  '.terraform',
  '.vault-token',
  '.credentials',
  '.secrets',
  'secrets',
  'credentials',
  '.gitconfig',
  'auth.json',
  '.boto',
  '.s3cfg',
  '.modal.toml',
  '.terraformrc',
]);
export function excluded(name) {
  const key = name.toLowerCase();
  return (
    reserved.has(key) ||
    key.startsWith('.env') ||
    /^(?:id_(?:rsa|dsa|ecdsa|ed25519)|\.?(?:secrets?|credentials)|(?:google-)?service[-_]?account[^.]*)(?:\.|$)/.test(
      key,
    ) ||
    /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|mobileprovision|tfstate)(?:\.|$)/.test(key)
  );
}
const inside = (base, target) => target === base || target.startsWith(base + sep);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function privateDirectory(path) {
  if (typeof path !== 'string' || !path.trim()) throw new Error('Expected a private directory.');
  const root = resolve(path);
  await mkdir(root, { mode: 0o700, recursive: true });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error('Use a private directory owned by this user with mode 0700.');
  }
  return realpath(root);
}

async function inGit(root) {
  for (let dir = root; ; dir = dirname(dir)) {
    try {
      await lstat(join(dir, '.git'));
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (dir === dirname(dir)) return false;
  }
}

// Never silently degrade to an unrestricted directory walk if Git fails.
// A standalone example with ignore rules uses a throwaway index outside the
// source tree. No Git metadata is written to the project itself.
async function gitFiles(root, temporary) {
  const options = {
    cwd: root,
    encoding: 'buffer',
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', HOME: homedir(), GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
  };
  const args = [];
  if (temporary) {
    await execute('/usr/bin/git', ['init', '--bare', '--quiet', '--template=', temporary], options);
    args.push('--git-dir=' + temporary, '--work-tree=' + root);
  }
  args.push(
    '-c',
    'core.fsmonitor=false',
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--deduplicate',
  );
  const { stdout } = await execute('/usr/bin/git', args, options);
  return utf8
    .decode(stdout)
    .split('\0')
    .filter((name) => name && !name.split('/').some(excluded));
}

async function listFiles(root, dest) {
  if (await inGit(root)) return gitFiles(root);
  const result = [];
  let hasIgnore = false;
  async function visit(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true, encoding: 'buffer' })) {
      const name = utf8.decode(entry.name);
      if (excluded(name)) continue;
      if (name === '.gitignore') hasIgnore = true;
      const path = join(dir, name);
      if (entry.isDirectory()) await visit(path);
      else result.push(relative(root, path));
    }
  }
  await visit(root);
  if (!hasIgnore) return result;
  const temporary = await mkdtemp(join(dest, 'index-'));
  try {
    return await gitFiles(root, temporary);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function capture(root, base, name) {
  if (isAbsolute(name) || name.split('/').some((part) => !part || part === '..' || part === '.')) {
    throw new Error('Unsupported snapshot path or nested repository.');
  }
  const from = join(root, name),
    to = join(base, name);
  let info;
  try {
    // A tracked directory may have been replaced by a link since the last commit.
    if ((await realpath(dirname(from))) !== dirname(from))
      throw new Error('Symlink in snapshot parent path.');
    info = await lstat(from);
  } catch (error) {
    if (error.code === 'ENOENT') return null; // tracked file deleted in the working tree
    throw error;
  }
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  if (info.isSymbolicLink()) {
    const target = utf8.decode(await readlink(from, { encoding: 'buffer' }));
    if (
      isAbsolute(target) ||
      !inside(base, resolve(dirname(to), target)) ||
      !inside(root, resolve(dirname(from), target)) ||
      !inside(root, await realpath(from))
    ) {
      throw new Error('Snapshot symlink escapes the project.');
    }
    return [name, 'link', target];
  }
  if (!info.isFile()) throw new Error('Snapshot contains a special file or nested repository.');
  const input = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.ino !== info.ino || stat.dev !== info.dev)
      throw new Error('Snapshot source changed.');
    const executable = Boolean(stat.mode & 0o111);
    const hash = createHash('sha256');
    const stream = input.createReadStream({ autoClose: false });
    stream.on('data', (chunk) => hash.update(chunk));
    await pipeline(stream, createWriteStream(to, { flags: 'wx', mode: executable ? 0o500 : 0o400 }));
    const after = await input.stat();
    if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs)
      throw new Error('File changed during snapshot.');
    return [name, executable ? 'exec' : 'file', hash.digest('hex')];
  } finally {
    await input.close();
  }
}

export async function createSnapshot({ root = process.cwd(), directory }) {
  function verify(base, storage) {
    if (inside(base, storage) && !inside(join(base, '.cheaper-ci'), storage)) {
      throw new Error('Keep snapshot storage outside the project or inside .cheaper-ci.');
    }
  }
  verify(resolve(root), resolve(directory));
  root = await realpath(root);
  const dest = await privateDirectory(directory);
  verify(root, dest);
  const path = await mkdtemp(join(dest, 'snapshot-'));
  try {
    const names = [...new Set(await listFiles(root, dest))].sort();
    const hash = createHash('sha256');
    const links = [];
    let files = 0;
    for (let i = 0; i < names.length; i += 16) {
      const batch = await Promise.allSettled(
        names.slice(i, i + 16).map((name) => capture(root, path, name)),
      );
      for (const item of batch) {
        if (item.status === 'rejected') throw item.reason;
        if (!item.value) continue;
        hash.update(JSON.stringify(item.value) + '\n');
        if (item.value[1] === 'link') links.push(item.value);
        files++;
      }
    }
    for (const [link, , target] of links) await symlink(target, join(path, link));
    for (const [link] of links) {
      const target = await realpath(join(path, link)).catch(() => null);
      if (!target || !inside(path, target))
        throw new Error('Snapshot symlink refers outside the selected files.');
    }
    return { path, digest: hash.digest('hex'), files };
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }
}
