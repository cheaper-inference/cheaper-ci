import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startWorker } from '../src/worker.js';

const repo = 'example/app',
  name = 'worker-123',
  label = 'cheaper-ci-123';
const endpoint = '/repos/example/app/actions/runners';
const response = { runner: { id: 42, name }, encoded_jit_config: 'fixtureToken+/==' };

async function fixture(t, script, handler = async () => response) {
  const root = await mkdtemp(join(process.cwd(), '.worker-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const distribution = join(root, 'example runner'),
    directory = join(root, 'pool');
  await mkdir(join(distribution, 'bin'), { recursive: true });
  await writeFile(join(distribution, 'bin', 'Runner.Listener'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(join(distribution, 'run.sh'), script, { mode: 0o700 });
  const calls = [];
  const request = async (...args) => {
    calls.push(args);
    return handler(...args);
  };
  return { options: { repo, name, label, distribution, directory, request }, calls };
}

test('private JIT copies run once without inheriting controller secrets, cleanup is idempotent', async (t) => {
  const { options, calls } = await fixture(
    t,
    `#!/bin/sh
set -eu
test "$#" -eq 0
test "$ACTIONS_RUNNER_INPUT_JITCONFIG" = "fixtureToken+/=="
test -z "\${CHEAPER_CI_PRIVATE_TEST+x}"
test -z "\${GH_TOKEN+x}"
test "$PATH" = "/usr/bin:/bin:/usr/sbin:/sbin"
test -x bin/Runner.Listener
echo home > "$HOME/marker"
echo temp > "$TMPDIR/marker"
echo copied > .runner
exit 7
`,
  );
  const savedValue = process.env.CHEAPER_CI_PRIVATE_TEST;
  process.env.CHEAPER_CI_PRIVATE_TEST = 'do-not-inherit';
  let worker;
  try {
    worker = await startWorker(options);
  } finally {
    if (savedValue === undefined) delete process.env.CHEAPER_CI_PRIVATE_TEST;
    else process.env.CHEAPER_CI_PRIVATE_TEST = savedValue;
  }
  assert.deepEqual(await worker.done, { code: 7, signal: null });
  assert.equal(worker.id, 42);
  assert.equal(worker.name, name);
  assert.equal(worker.label, label);
  assert.ok(!JSON.stringify(worker).includes('fixtureToken'));
  const entries = await readdir(options.directory);
  assert.equal(entries.length, 1);
  const slot = join(options.directory, entries[0]);
  assert.equal((await stat(slot)).mode & 0o777, 0o700);
  for (const dir of ['home', 'tmp']) assert.ok(await readFile(join(slot, dir, 'marker')));
  assert.ok(!(await readdir(options.distribution)).includes('.runner'));
  await Promise.all([worker.stop(), worker.cleanup(), worker.cleanup()]);
  assert.deepEqual(await readdir(options.directory), []);
  assert.deepEqual(calls, [
    [
      'POST',
      endpoint + '/generate-jitconfig',
      { name, runner_group_id: 1, labels: [label], work_folder: '_work' },
    ],
    ['DELETE', endpoint + '/42'],
  ]);
});

test('a running shell and its child stop together, and an already removed runner is fine', async (t) => {
  const { options, calls } = await fixture(
    t,
    `#!/bin/sh
trap 'wait; exit 0' TERM
sleep 15 &
echo "$!" > "$HOME/pid"
wait
`,
    async (method) => {
      if (method === 'DELETE') throw Object.assign(new Error('missing'), { status: 404 });
      return response;
    },
  );
  const worker = await startWorker({ ...options, group: 9 });
  try {
    const [dir] = await readdir(options.directory);
    let pid;
    for (let i = 0; i < 100 && !pid; i++) {
      pid = Number(await readFile(join(options.directory, dir, 'home/pid'), 'utf8').catch(() => 0));
      if (!pid) await delay(10);
    }
    assert.ok(pid > 1);
    assert.equal(calls[0][2].runner_group_id, 9);
    await Promise.all([worker.stop(), worker.stop()]);
    await worker.done;
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    await worker.cleanup();
  }
  assert.deepEqual(await readdir(options.directory), []);
});

test('launch failure unregisters only a verified identity and never exposes JIT configuration', async (t) => {
  for (const result of [
    response,
    { ...response, runner: { id: 42, name, ephemeral: false } },
    { ...response, runner: { id: 42, name, labels: [{ name: 'wrong' }] } },
    { ...response, encoded_jit_config: 'fixtureToken *' },
    { ...response, runner: { id: 17, name: 'other-runner' } },
  ]) {
    const { options, calls } = await fixture(t, '#!/does/not/exist\n', async () => result);
    await assert.rejects(startWorker(options), (error) => {
      assert.doesNotMatch(String(error.stack), /fixtureToken/);
      assert.equal('spawnargs' in error, false);
      return true;
    });
    assert.deepEqual(calls.slice(1), result.runner.id === 42 ? [['DELETE', endpoint + '/42']] : []);
    assert.deepEqual(await readdir(options.directory), []);
  }
});

test('failed registration is sanitized and a dirty distribution never registers', async (t) => {
  const { options, calls } = await fixture(t, '#!/bin/sh\nexit 0\n', () => {
    throw new Error('secret');
  });
  await assert.rejects(startWorker(options), (error) => {
    assert.match(error.message, /registration failed/);
    assert.doesNotMatch(error.stack, /secret/);
    return true;
  });
  assert.deepEqual(await readdir(options.directory), []);
  await writeFile(join(options.distribution, '.credentials'), 'stale');
  await assert.rejects(startWorker(options), /unconfigured/);
  await assert.rejects(startWorker({ ...options, repo: 'owner/..' }), /OWNER/);
  await assert.rejects(startWorker({ ...options, label: 'runner && exit' }), /Invalid/);
  assert.equal(calls.length, 1);
});

test('failed DELETE still removes local files and allows retry', async (t) => {
  let deletes = 0;
  const { options } = await fixture(t, '#!/bin/sh\nexit 0\n', (method) => {
    if (method === 'DELETE' && ++deletes === 1) throw Object.assign(new Error('secret'), { status: 403 });
    return response;
  });
  const worker = await startWorker(options);
  await worker.done;
  await assert.rejects(worker.cleanup(), /Could not deregister GitHub runner 42/);
  assert.deepEqual(await readdir(options.directory), []);
  await worker.cleanup();
  assert.equal(deletes, 2);
});
