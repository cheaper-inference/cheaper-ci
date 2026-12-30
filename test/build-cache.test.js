import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeLocal } from '../src/local-executor.js';
import { createSnapshot } from '../src/snapshot.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cci-build-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'root');
  const buildCacheDirectory = join(directory, 'build');
  await mkdir(root);
  const snapshot = await createSnapshot({ root, directory });
  async function run(script, extra = {}) {
    let stdout = '';
    const result = await executeLocal({
      directory,
      snapshot,
      buildCacheDirectory,
      buildCachePaths: ['.next/cache'],
      job: { id: 'build', steps: [['node', '-e', "const fs = require('node:fs'); " + script]] },
      onLog(stream, chunk) {
        if (stream === 'stdout') stdout += chunk;
      },
      ...extra,
    });
    return [result.code, stdout.trim()];
  }
  return { run, root, directory, buildCacheDirectory };
}

test('successful builds warm future runs and failed builds never replace a good cache', async (t) => {
  const { run } = await fixture(t);
  const script = `
    fs.mkdirSync('.next/cache',{ recursive:true });
    const file = '.next/cache/value';
    const n = fs.existsSync(file) ? Number(fs.readFileSync(file)) : 0;
    console.log(n);
    fs.writeFileSync(file, String(n+1));
  `;
  assert.deepEqual(await run(script), [0, '0']);
  assert.deepEqual(await run(script + 'process.exit(7)'), [7, '1']);
  assert.deepEqual(await run(script), [0, '1']);
  assert.deepEqual(await run(script), [0, '2']);
});

test('cache restore cannot replace files already in the source', async (t) => {
  const { run, root, directory } = await fixture(t);
  await run("fs.mkdirSync('.next/cache',{recursive:true}); fs.writeFileSync('.next/cache/value','cached')");
  await mkdir(join(root, '.next/cache'), { recursive: true });
  await writeFile(join(root, '.next/cache/value'), 'original');
  const snapshot = await createSnapshot({ root, directory });
  const show = "console.log(fs.readFileSync('.next/cache/value','utf8'))";
  assert.deepEqual(await run(show, { snapshot }), [0, 'original']);
  assert.deepEqual(await run(show), [0, 'cached']);
});

test('unsafe paths are rejected and links cannot escape during save or restore', async (t) => {
  const { run, directory, buildCacheDirectory } = await fixture(t);
  for (const name of ['../outside', '/tmp/cache', '.env', 'x//y', '.git/objects']) {
    await assert.rejects(run('', { buildCachePaths: [name] }), /safe project-relative/);
  }
  const outside = join(directory, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'content'), 'private');
  const link = JSON.stringify(outside);
  assert.deepEqual(await run(`fs.symlinkSync(${link}, '.next')`), [0, '']);
  assert.deepEqual(await readdir(buildCacheDirectory), []);
  await run("fs.mkdirSync('.next/cache',{recursive:true}); fs.writeFileSync('.next/cache/value','cached')");
  const [slot] = await readdir(buildCacheDirectory);
  await symlink(outside, join(buildCacheDirectory, slot, 'bad-link'));
  assert.deepEqual(await run("console.log(fs.existsSync('.next/cache'))"), [0, 'false']);
  assert.equal(await readFile(join(outside, 'content'), 'utf8'), 'private');
});
