import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSnapshot } from '../src/snapshot.js';

async function project(t) {
  const base = await mkdtemp(join(tmpdir(), 'cci-snapshot-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'repo');
  await mkdir(root);
  return { root, directory: join(base, 'state'), base };
}

test('captures dirty tracked and untracked bytes, including spaces and ignored-but-tracked files', async (t) => {
  const options = await project(t);
  const { root } = options;
  const git = (...args) =>
    execFileSync('/usr/bin/git', args, { cwd: root, env: { PATH: '/usr/bin:/bin' } });
  git('init', '--quiet');
  await writeFile(join(root, 'source.js'), 'initial');
  await writeFile(join(root, 'gone'), 'old');
  git('add', '--', 'source.js', 'gone');
  await writeFile(join(root, 'source.js'), 'current');
  await unlink(join(root, 'gone'));
  await writeFile(join(root, '.gitignore'), 'source.js\nignore.me\n');
  await writeFile(join(root, 'ignore.me'), 'ignored');
  await writeFile(join(root, 'new file'), 'new');
  const a = await createSnapshot(options);
  const b = await createSnapshot(options);
  assert.deepEqual((await readdir(a.path)).sort(), ['.gitignore', 'new file', 'source.js']);
  assert.equal(a.files, 3);
  assert.equal(a.digest, b.digest);
  assert.match(a.digest, /^[0-9a-f]{64}$/);
  assert.notEqual(a.path, b.path);
  await writeFile(join(root, 'source.js'), 'another edit');
  assert.equal(await readFile(join(a.path, 'source.js'), 'utf8'), 'current');
  assert.equal((await stat(join(a.path, 'source.js'))).mode & 0o222, 0);
  const c = await createSnapshot(options);
  assert.notEqual(c.digest, b.digest);
  await chmod(join(root, 'source.js'), 0o755);
  assert.notEqual((await createSnapshot(options)).digest, c.digest);
});

test('non-Git examples exclude private state, nested credentials and dependency trees', async (t) => {
  const { root } = await project(t);
  const directory = join(root, '.cheaper-ci', 'run-1');
  for (const path of [
    '.env.local',
    '.npmrc',
    '.env',
    'nested/deploy.key',
    '.ssh/id_rsa',
    'nested/credentials.json',
    'node_modules/a/index.js',
    'secret.pem',
    '.cheaper-ci/config',
  ]) {
    const full = join(root, path);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, 'excluded');
  }
  await writeFile(join(root, 'main.js'), 'file');
  await symlink('main.js', join(root, 'link'));
  const snap = await createSnapshot({ root, directory });
  assert.deepEqual((await readdir(snap.path)).sort(), ['link', 'main.js']);
  assert.equal(await readlink(join(snap.path, 'link')), 'main.js');
  assert.equal(await readFile(join(snap.path, 'link'), 'utf8'), 'file');
});

test('rejects escaping links, links to excluded files, special files and unsafe snapshot storage', async (t) => {
  const options = await project(t);
  const { root, directory, base } = options;
  await writeFile(join(base, 'outside'), 'untouched');
  const link = join(root, 'link');
  await symlink('../outside', link);
  await assert.rejects(createSnapshot(options), /symlink/);
  await unlink(link);
  await writeFile(join(root, '.env'), 'excluded');
  await symlink('.env', link);
  await assert.rejects(createSnapshot(options), /symlink/);
  await unlink(link);
  execFileSync('/usr/bin/mkfifo', [join(root, 'pipe')]);
  await assert.rejects(createSnapshot(options), /special/);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(createSnapshot({ root, directory: join(root, 'unsafe') }), /outside/);
  await chmod(directory, 0o755);
  await assert.rejects(createSnapshot(options), /0700/);
});

test('a tracked directory replaced with an external symlink cannot be traversed', async (t) => {
  const options = await project(t);
  const { root, base } = options;
  const git = (...args) =>
    execFileSync('/usr/bin/git', args, { cwd: root, env: { PATH: '/usr/bin:/bin' } });
  git('init', '--quiet');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/file'), 'inside');
  git('add', 'src/file');
  await rm(join(root, 'src'), { recursive: true });
  await writeFile(join(base, 'file'), 'outside');
  await symlink('..', join(root, 'src'));
  await assert.rejects(createSnapshot(options), /symlink/i);
});

test('standalone examples with .gitignore use Git rules without modifying the source tree', async (t) => {
  const options = await project(t);
  const { root } = options;
  await writeFile(join(root, '.gitignore'), '*.txt\n!important.txt\n');
  await writeFile(join(root, 'ignored.txt'), 'private');
  await writeFile(join(root, 'important.txt'), 'ok');
  const snap = await createSnapshot(options);
  assert.deepEqual((await readdir(snap.path)).sort(), ['.gitignore', 'important.txt']);
  assert.equal((await readdir(root)).includes('.git'), false);
  assert.equal((await readdir(options.directory)).length, 1);
});
