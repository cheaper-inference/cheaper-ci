import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeLocal } from '../src/local-executor.js';
import { createSnapshot } from '../src/snapshot.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cci-exec-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'project');
  await mkdir(root);
  await writeFile(join(root, 'input'), 'source');
  const snapshot = await createSnapshot({ root, directory });
  const log = { stdout: '', stderr: '' };
  const run = (steps, options = {}) =>
    executeLocal({
      snapshot,
      directory,
      job: { id: 'test', steps, timeoutSeconds: 5 },
      onLog: (stream, chunk) => {
        assert.ok(Buffer.isBuffer(chunk));
        log[stream] += chunk.toString();
      },
      ...options,
    });
  return { root, directory, snapshot, run, log };
}

test('each job gets a fresh writable copy and private HOME, receives only explicit environment and literal arguments', async (t) => {
  const { root, directory, snapshot, run, log } = await fixture(t);
  const previous = process.env.CCI_EXAMPLE_ENV;
  process.env.CCI_EXAMPLE_ENV = 'not-visible';
  t.after(() => {
    if (previous === undefined) delete process.env.CCI_EXAMPLE_ENV;
    else process.env.CCI_EXAMPLE_ENV = previous;
  });
  const job = {
    id: 'unit',
    env: { FOO: 'bar' },
    steps: [
      [
        'node',
        '-e',
        `
      const fs = require('node:fs');
      if (process.env.CCI_EXAMPLE_ENV || process.env.FOO !== 'bar' || process.env.CI !== 'true') process.exit(1);
      fs.writeFileSync('input', 'new');
      fs.writeFileSync(process.env.HOME + '/test', 'private');
      console.log(process.argv[1]);
      console.error('stderr captured');
    `,
        '$(echo bad) ; echo not-run',
      ],
      ['node', '-e', "if(require('node:fs').readFileSync('input','utf8') !== 'new') process.exit(1)"],
    ],
  };
  assert.deepEqual(await run(null, { job }), { code: 0 });
  assert.match(log.stdout, /\$\(echo bad\) ; echo not-run/);
  assert.match(log.stderr, /stderr captured/);
  assert.equal(
    (
      await run([
        [
          'node',
          '-e',
          `
    const fs = require('node:fs');
    if (fs.existsSync(process.env.HOME + '/test') || fs.readFileSync('input','utf8') !== 'source') process.exit(1);
  `,
        ],
      ])
    ).code,
    0,
  );
  for (const dir of [root, snapshot.path])
    assert.equal(await readFile(join(dir, 'input'), 'utf8'), 'source');
  assert.ok((await readdir(directory)).every((name) => !name.startsWith('job-')));
});

test('command failures stop subsequent steps, missing binaries are reported, and env overrides are rejected', async (t) => {
  const { run, log } = await fixture(t);
  assert.equal(
    (
      await run([
        ['node', '-e', 'process.exit(7)'],
        ['node', '--version'],
      ])
    ).code,
    7,
  );
  assert.equal(log.stdout, '');
  assert.equal((await run([['nonexistent-cci-fixture-binary']])).code, 127);
  assert.match(log.stderr, /Could not start/);
  await assert.rejects(
    run(null, { job: { steps: [['node', '--version']], env: { HOME: '/tmp' } } }),
    /reserved/,
  );
  await assert.rejects(run(['node --version']), /argument arrays/);
});

test('job timeout and cancellation kill the local process group and remove disposable workspaces', async (t) => {
  const { directory, run } = await fixture(t);
  const hang = ['node', '-e', 'setTimeout(() => {}, 15000)'];
  const timed = await run(null, { job: { steps: [hang], timeoutSeconds: 0.1 } });
  assert.deepEqual(timed, { code: 124, timedOut: true });
  const abort = new AbortController();
  let child;
  const result = await run(
    [
      [
        'node',
        '-e',
        `
    const subprocess = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 15000)']);
    process.on('SIGTERM', () => subprocess.once('exit', () => process.exit(0)));
    console.log(subprocess.pid);
  `,
      ],
    ],
    {
      signal: abort.signal,
      onLog: (_, chunk) => {
        child = Number(chunk);
        abort.abort();
      },
    },
  );
  assert.equal(result.code, 130);
  assert.ok(child > 1);
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
  assert.equal((await run([hang], { signal: abort.signal })).code, 130);
  assert.ok((await readdir(directory)).every((name) => !name.startsWith('job-')));
});

test('npm cache persistence requires an explicit project cache directory', async (t) => {
  const { directory, log, run } = await fixture(t);
  const steps = [
    [
      'node',
      '-e',
      `
    const fs = require('node:fs'), cache = process.env.npm_config_cache;
    fs.mkdirSync(cache, { recursive: true });
    console.log(fs.existsSync(cache+'/marker') ? 'warm' : 'cold');
    fs.writeFileSync(cache+'/marker', 'x');
  `,
    ],
  ];
  const cacheDirectory = join(directory, 'npm');
  for (const options of [{}, {}, { cacheDirectory }, { cacheDirectory }]) {
    assert.equal((await run(steps, options)).code, 0);
  }
  assert.equal(log.stdout, 'cold\ncold\ncold\nwarm\n');
});

test('real npm runs an offline script using the selected private package cache', async (t) => {
  const { directory, root, run, log } = await fixture(t);
  const cacheDirectory = join(directory, 'npm');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      private: true,
      scripts: { test: 'node check.cjs' },
    }),
  );
  await writeFile(join(root, 'check.cjs'), 'console.log(process.env.npm_config_cache)');
  const snapshot = await createSnapshot({ root, directory });
  const outcome = await run([['npm', '--offline', '--no-update-notifier', '--silent', 'test']], {
    snapshot,
    cacheDirectory,
  });
  assert.equal(outcome.code, 0, log.stderr);
  assert.equal(log.stdout.trim(), await realpath(cacheDirectory));
});
