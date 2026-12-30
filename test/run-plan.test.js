import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPlan, orderedReady } from '../src/run-plan.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cheaper-ci-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = (file, content) =>
    writeFile(join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
  return { root, put };
}

test('explicit commands bypass manifests and retain literal arguments', async (t) => {
  const { root, put } = await fixture(t);
  await put('cheaper-ci.yml', '{');
  const command = ['node', '-e', 'console.log("hello world")', '$(echo data)'];
  const plan = await loadPlan({ root, command });
  assert.equal(plan.source, 'command');
  assert.deepEqual(plan.jobs[0].steps, [command]);
  for (const bad of [[], [''], 'npm test', ['node', 4], ['node', 'bad\0arg']])
    await assert.rejects(loadPlan({ root, command: bad }));
});

test('uses npm fallback only for a missing implicit plan and a real test script', async (t) => {
  const { root, put } = await fixture(t);
  await put('package.json', { scripts: {} });
  await assert.rejects(loadPlan({ root }), /npm test/);
  await put('package.json', { scripts: { test: 'node --test' } });
  assert.deepEqual((await loadPlan({ root })).jobs[0].steps, [['npm', 'test']]);
  await put('package-lock.json', {});
  assert.deepEqual((await loadPlan({ root })).jobs[0].steps, [
    ['npm', 'ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'],
    ['npm', 'test'],
  ]);
  await assert.rejects(loadPlan({ root, file: 'missing.yml' }));
  await put('cheaper-ci.yml', 'version: 1');
  await assert.rejects(loadPlan({ root }), /jobs/);
});

test('custom plans resolve from project root and never acquire automatic install steps', async (t) => {
  const { root, put } = await fixture(t);
  await mkdir(join(root, 'ci'));
  await put('package-lock.json', {});
  await put(
    'ci/local.yml',
    'version: 1\njobs:\n  check:\n    steps: [[node, --version]]\n    env: {CI: "true"}',
  );
  const plan = await loadPlan({ root, file: 'ci/local.yml' });
  assert.equal(plan.source, 'ci/local.yml');
  assert.deepEqual(plan.jobs, [
    {
      id: 'check',
      steps: [['node', '--version']],
      needs: [],
      timeoutSeconds: 600,
      estimatedSeconds: 60,
      env: { CI: 'true' },
    },
  ]);
  await symlink('ci/local.yml', join(root, 'linked.yml'));
  await assert.rejects(loadPlan({ root, file: 'linked.yml' }), /symlinks/);
  await assert.rejects(loadPlan({ root, file: '../other.yml' }), /inside/);
});

test('rejects mistakes and dangerous environment overrides before starting any step', async (t) => {
  const { root, put } = await fixture(t);
  const job = { steps: [['node', '--version']] };
  const badJobs = [
    { steps: ['node --version'] },
    { steps: [] },
    { steps: [['node', true]] },
    { ...job, need: [] },
    { ...job, needs: ['missing'] },
    { ...job, needs: ['other', 'other'] },
    { ...job, timeoutSeconds: 0 },
    { ...job, estimatedSeconds: '10' },
    { ...job, selection: { input: 'selection.json' } },
    { ...job, selection: { input: 'x', typo: 1 } },
    ...[
      'NODE_OPTIONS',
      'Path',
      'BASH_ENV',
      'LD_PRELOAD',
      'GH_TOKEN',
      'API_KEY',
      'GIT_DIR',
      'A=B',
      'HOME',
    ].map((key) => ({ ...job, env: { [key]: 'bad' } })),
    { ...job, env: { OK: 'a\nb' } },
    { ...job, env: { CI: false } },
  ];
  for (const bad of badJobs) {
    await put('cheaper-ci.yml', { version: 1, jobs: { check: bad, other: job } });
    await assert.rejects(loadPlan({ root }));
  }
  for (const bad of [
    'version: 1\nversion: 1\njobs: {}',
    'version: 1\njobs:\n  a: &job {steps: [[node]]}\n  b: *job',
    { version: 2, jobs: { job } },
    { version: 1, metadata: {}, jobs: { job } },
    { version: 1, jobs: { constructor: job } },
    { version: 1, jobs: { 'wrong id': job } },
    { version: 1, jobs: { a: { ...job, needs: ['b'] }, b: { ...job, needs: ['a'] } } },
  ]) {
    await put('cheaper-ci.yml', bad);
    await assert.rejects(loadPlan({ root }));
  }
});

test('prioritizes the longest downstream chain, respects prerequisites and uses positive observed times', () => {
  const jobs = [
    { id: 'independent', needs: [], estimatedSeconds: 7 },
    { id: 'short', needs: [], estimatedSeconds: 1 },
    { id: 'long', needs: ['short'], estimatedSeconds: 8 },
    { id: 'other', needs: ['short'], estimatedSeconds: 5 },
    { id: 'join', needs: ['independent', 'long'], estimatedSeconds: 2 },
  ];
  const ready = (states, times) => orderedReady(jobs, states, times).map((job) => job.id);
  assert.deepEqual(ready({}), ['short', 'independent']);
  assert.deepEqual(ready({}, { long: 1, other: -1 }), ['independent', 'short']);
  assert.deepEqual(ready({}, { long: 0 }), ['short', 'independent']);
  assert.deepEqual(ready({ short: 'failed' }), ['independent']);
  assert.deepEqual(ready({ short: 'success', independent: 'running' }), ['long', 'other']);
  assert.deepEqual(ready({ short: 'success', independent: 'success', long: 'success' }), ['other', 'join']);
});

test('an optional matching selection narrows only the current Node test inventory and honors --full', async (t) => {
  const { root, put } = await fixture(t);
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root },
    });
  git('init', '-q');
  await put('cheaper-ci.yml', {
    version: 1,
    jobs: { unit: { steps: [['node', '--test']], selection: { input: 'selection.json' } } },
  });
  await put('selection.json', {
    files: ['cart.test.js', 'catalog.test.js'],
    coverage: { byTest: { 'cart.test.js': ['cart.js'], 'catalog.test.js': ['catalog.js'] } },
  });
  await put('cart.js', 'initial');
  await put('catalog.js', 'initial');
  await put('cart.test.js', '');
  await put('catalog.test.js', '');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const unit = async (full = false) => (await loadPlan({ root, full })).jobs[0];
  assert.equal((await unit()).selection.mode, 'full');
  await put('cart.js', 'updated');
  assert.deepEqual((await unit()).steps, [['node', '--test', 'cart.test.js']]);
  assert.deepEqual((await unit(true)).steps, [['node', '--test']]);
  await put('new.test.js', '');
  assert.equal((await unit()).selection.mode, 'full');
  await rm(join(root, 'new.test.js'));
  await put('unknown.txt', '');
  assert.equal((await unit()).selection.mode, 'full');
  await rm(join(root, 'unknown.txt'));
  await put('selection.json', '{');
  assert.equal((await unit()).selection.mode, 'full');
  await rm(join(root, 'selection.json'));
  assert.equal((await unit()).selection.mode, 'full');
});

test('offline example finishes in dependency order with no installation', async () => {
  const root = fileURLToPath(new URL('../examples/standalone/', import.meta.url));
  const { jobs } = await loadPlan({ root });
  const states = {};
  for (let i = 0; i < jobs.length; i++) {
    const [job] = orderedReady(jobs, states);
    for (const [cmd, ...args] of job.steps) {
      assert.equal(cmd, 'node');
      execFileSync(process.execPath, args, { cwd: root, env: { PATH: process.env.PATH, ...job.env } });
    }
    states[job.id] = 'success';
  }
  assert.deepEqual(Object.keys(states), ['syntax', 'totals', 'smoke', 'checkout']);
});
