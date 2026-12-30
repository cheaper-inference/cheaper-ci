import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { runProject } from '../src/run.js';
import { runQueue } from '../src/queue.js';
import { createSlots } from '../src/slots.js';

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'cci-run-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'source'),
    state = join(base, 'state');
  await mkdir(root);
  await writeFile(join(root, 'index.js'), 'console.log("ran cleanly")');
  const args = { root, state, json: true };
  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [resolve('bin/cheaper-ci.js'), 'run', '--root', root, '--state', state, '--json', ...args],
      { encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH, HOME: base } },
    );
  return { base, root, state, args, cli };
}

test('standalone dry run never executes steps, allocates slots, or requires cloud credentials', async (t) => {
  const { state, cli } = await fixture(t);
  const result = cli('--dry-run', '--cloud', 'modal', '--', 'node', '--help');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).ready, ['command']);
  await assert.rejects(stat(state), { code: 'ENOENT' });
  for (const params of [
    ['--cloud', 'modal'],
    ['--cloud-slots', '1'],
    ['--slots', '0'],
    ['--cache-path', '../escape'],
    ['--cloud', 'other'],
  ]) {
    const failure = cli(...params, '--', 'node', 'index.js');
    assert.equal(failure.status, 1);
    assert.ok(!failure.stdout.includes('ran cleanly'));
  }
});

test('the CLI runs a trusted command from a copy and returns the actual failure code and private log', async (t) => {
  const { root, cli } = await fixture(t);
  const result = cli(
    '--',
    'node',
    '-e',
    'require("fs").writeFileSync("index.js","changed");console.log("bad test");process.exit(13)',
  );
  assert.equal(result.status, 13, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'failed');
  assert.equal(report.cloudJobs, 0);
  assert.equal(report.jobs[0].code, 13);
  assert.equal(await readFile(join(root, 'index.js'), 'utf8'), 'console.log("ran cleanly")');
  assert.equal(await readFile(join(report.directory, 'command.log'), 'utf8'), 'bad test\n');
  assert.equal((await stat(join(report.directory, 'command.log'))).mode & 0o077, 0);
  assert.deepEqual(JSON.parse(await readFile(join(report.directory, 'receipt.json'))), report);
  assert.deepEqual((await readdir(report.directory)).sort(), ['command.log', 'receipt.json']);
});

test('the full demo runs without GitHub and tracks the longest remaining dependency chain', async (t) => {
  const { args } = await fixture(t);
  const output = await runProject({ ...args, root: 'examples/standalone', slots: 1 });
  assert.equal(output.status, 'success');
  assert.equal(output.cloudJobs, 0);
  assert.equal(output.jobs.length, 4);
  assert.ok(output.jobs.every((j) => j.executor === 'local'));
  const byStart = [...output.jobs].sort((a, b) => a.offsetMs - b.offsetMs).map((j) => j.id);
  assert.equal(byStart[0], 'syntax');
  assert.equal(byStart.at(-1), 'checkout');
  const learned = await runProject({ ...args, root: 'examples/standalone', 'dry-run': true });
  assert.equal(
    learned.jobs.find((j) => j.id === 'totals').estimatedSeconds,
    output.jobs.find((j) => j.id === 'totals').elapsedMs / 1000,
  );
});

test('a failed prerequisite skips only its own descendants, without a retry', async (t) => {
  const { args, root } = await fixture(t);
  const job = (needs = [], code = 0) => ({ steps: [['node', '-e', 'process.exit(' + code + ')']], needs });
  await writeFile(
    join(root, 'cheaper-ci.yml'),
    JSON.stringify({
      version: 1,
      jobs: { downstream: job(['middle']), middle: job(['fail']), fail: job([], 4), independent: job() },
    }),
  );
  const result = await runProject({ ...args, slots: 2 });
  assert.equal(result.status, 'failed');
  assert.deepEqual(
    result.jobs.map((j) => j.status),
    ['skipped', 'skipped', 'failed', 'success'],
  );
  assert.equal(result.jobs[0].blockedBy, 'middle');
  assert.equal(result.jobs[2].code, 4);
});

test('process-wide reservations are exclusive and pausing prevents additional work', async (t) => {
  const { state } = await fixture(t);
  const instances = await Promise.all(
    Array.from({ length: 8 }, () => createSlots({ state, localSlots: 2, cloudSlots: 1 })),
  );
  const all = await Promise.all(instances.map((s) => s.reserve()));
  const leases = all.filter(Boolean);
  assert.equal(leases.filter((l) => l.type === 'local').length, 2);
  assert.equal(leases.filter((l) => l.type === 'modal').length, 1);
  assert.equal(await instances[0].reserve(), null);
  await Promise.all(leases.map((l) => l.release()));
  await writeFile(join(state, 'PAUSE'), '');
  assert.equal(await instances[1].reserve(), null);
});

const job = (id, seconds = 1) => ({ id, estimatedSeconds: seconds, needs: [] });
test('a full machine overflows once, respects the session cap and continues locally', async (t) => {
  const { state } = await fixture(t);
  const slots = await createSlots({ state, localSlots: 1, cloudSlots: 1 });
  const trace = [];
  const result = await runQueue({
    jobs: [job('short'), job('long', 9), job('medium', 4)],
    slots,
    maxCloudJobs: 1,
    execute: async (j, executor) => {
      trace.push([j.id, executor]);
      await delay(j.id === 'long' ? 75 : 2);
      return { code: 0 };
    },
  });
  assert.equal(result.status, 'success');
  assert.equal(result.cloudJobs, 1);
  assert.deepEqual(trace, [
    ['long', 'local'],
    ['medium', 'modal'],
    ['short', 'local'],
  ]);
  assert.equal((await slots.inspect()).local, 1);
});

test('a busy slot times out, and an unavailable provider never causes implicit local replay', async (t) => {
  const { state } = await fixture(t);
  const slots = await createSlots({ state, localSlots: 1, cloudSlots: 1 });
  const lock = await slots.reserve();
  const calls = [];
  const execute = async (j, executor) => {
    calls.push(executor);
    throw new Error('private payload');
  };
  const blocked = await runQueue({ jobs: [job('test')], slots, waitSeconds: 0, execute });
  assert.equal(blocked.jobs[0].code, 75);
  const error = await runQueue({ jobs: [job('test')], slots, waitSeconds: 0, execute, maxCloudJobs: 1 });
  assert.equal(error.status, 'failed');
  assert.deepEqual(calls, ['modal']);
  assert.ok(!JSON.stringify(error).includes('private payload'));
  assert.equal((await slots.inspect()).modal, 1);
  await lock.release();
});

test('queue cancellation stops new admissions and releases the active lease', async (t) => {
  const { state } = await fixture(t);
  const slots = await createSlots({ state, localSlots: 1 });
  const controller = new AbortController();
  const result = await runQueue({
    jobs: [job('first'), job('second')],
    slots,
    signal: controller.signal,
    execute: async () => {
      controller.abort();
      return { code: 130 };
    },
  });
  assert.equal(result.status, 'cancelled');
  assert.ok(result.jobs.every((j) => j.status === 'cancelled'));
  assert.equal((await slots.inspect()).local, 1);
});

test('storing receipts under a Git checkout never puts a job inside that checkout', async (t) => {
  const { root } = await fixture(t);
  const git = spawnSync('git', ['init', '--quiet'], { cwd: root });
  assert.equal(git.status, 0);
  await writeFile(join(root, '.gitignore'), '.cheaper-ci/\n');
  const result = await runProject({ root, json: true, state: join(root, '.cheaper-ci') }, [
    'node',
    '-e',
    'const {spawnSync}=require("node:child_process"); console.log(process.cwd()); if(spawnSync("git",["rev-parse","--show-toplevel"]).status===0) process.exit(2);',
  ]);
  assert.equal(result.status, 'success');
  const work = await readFile(join(result.directory, 'command.log'), 'utf8');
  assert.equal(work.includes(root), false);
  assert.ok(result.directory.includes(join('.cheaper-ci', 'projects')));
});
