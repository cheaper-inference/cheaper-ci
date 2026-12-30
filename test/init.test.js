import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { initWorkflow, renderWorkflow } from '../src/init.js';

const vendor = '.github/cheaper-ci';
const router = vendor + '/routing/index.js';
const workflow = '.github/workflows/cheaper-ci.yml';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cci-init-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'project');
  const outside = join(root, 'outside');
  await mkdir(directory);
  await mkdir(outside);
  return { directory, outside };
}

test('the private default-branch router uses pinned actions and limits secret access to one step', async () => {
  const yaml = renderWorkflow();
  const doc = parse(yaml);
  assert.deepEqual(doc.on, { push: { branches: ['**'] }, workflow_dispatch: null });
  assert.deepEqual(doc.permissions, { contents: 'read' });
  const { route, test: checks } = doc.jobs;
  assert.equal(route.name, 'Cheaper CI route [linux-x64/test]');
  assert.equal(route['runs-on'], 'ubuntu-latest');
  assert.match(route.if, /github\.event\.repository\.private == true/);
  assert.match(route.if, /!github\.event\.deleted/);
  assert.match(
    route.if,
    /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/,
  );
  const [guard, checkout, setup, select, verify] = route.steps;
  assert.equal(guard.env.DEFAULT_BRANCH, '${{ github.event.repository.default_branch }}');
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  assert.equal(checkout.with['sparse-checkout'], '/.github/cheaper-ci/');
  assert.equal(checkout.with['sparse-checkout-cone-mode'], false);
  const own = parse(await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
  const [ownCheckout, ownSetup] = own.jobs.test.steps;
  for (const [first, second] of [[checkout, setup], checks.steps]) {
    assert.equal(first.uses, ownCheckout.uses);
    assert.equal(second.uses, ownSetup.uses);
    assert.equal(first.with['persist-credentials'], false);
    assert.equal(second.with['node-version'], '22');
  }
  assert.equal(select.run, 'node ' + router);
  assert.equal(select.id, 'route');
  assert.deepEqual(select.env, {
    CCI_RUNNERS_READ: '${{ secrets.CHEAPER_CI_READ }}',
    CCI_POOL: 'linux-x64',
    CCI_KEY: 'test',
    CCI_DEFAULT: 'ubuntu-latest',
    CCI_WAIT: '20',
    CCI_OFFERS: '${{ vars.CHEAPER_CI_OFFERS }}',
    CCI_MARKUP: '${{ vars.CHEAPER_CI_MARKUP }}',
  });
  assert.equal(JSON.stringify(doc).match(/secrets\./g).length, 1);
  assert.equal(verify.env.ROUTED_RUNNER, route.outputs.runner);
  assert.equal(route.outputs.runner, '${{ steps.route.outputs.runner }}');
  assert.equal(checks.name, 'Test');
  assert.equal(checks.needs, 'route');
  assert.equal(checks.if, "${{ needs.route.result == 'success' }}");
  assert.equal(route.outputs.attempt, '${{ steps.route.outputs.attempt }}');
  assert.equal(
    checks['runs-on'],
    "${{ needs.route.outputs.attempt == github.run_attempt && needs.route.outputs.runner || 'ubuntu-latest' }}",
  );
  assert.deepEqual(
    checks.steps.slice(2).map((s) => s.run),
    ['npm ci --ignore-scripts', 'npm test'],
  );
});

test(
  'branch equality is case sensitive and the route fails when selection produces no output',
  { skip: process.platform === 'win32' },
  () => {
    const { steps } = parse(renderWorkflow()).jobs.route;
    const guard = (ref) =>
      spawnSync('/bin/sh', ['-c', steps[0].run], {
        env: { DEFAULT_BRANCH: 'main', GITHUB_REF: ref },
      }).status;
    assert.equal(guard('refs/heads/main'), 0);
    assert.equal(guard('refs/heads/Main'), 1);
    assert.equal(guard('refs/heads/feature'), 1);
    assert.equal(guard('refs/tags/main'), 1);
    const verify = (runner) =>
      spawnSync('/bin/sh', ['-c', steps.at(-1).run], {
        env: { ROUTED_RUNNER: runner },
      }).status;
    assert.equal(verify(''), 1);
    assert.equal(verify('ubuntu-latest'), 0);
  },
);

test('creates a standalone router that can select a cloud fallback with no dependencies or credentials', async (t) => {
  const { directory } = await fixture(t);
  const paths = await initWorkflow({
    directory,
    pool: 'darwin-arm64',
    workflow: 'ios.yaml',
    defaultLabel: 'macos-latest',
  });
  const sources = ['src/route.js', 'src/offers.js', 'src/runner-api.js', 'routing/index.js'];
  assert.deepEqual(paths, [
    '.github/workflows/ios.yaml',
    vendor + '/package.json',
    ...sources.map((p) => vendor + '/' + p),
  ]);
  const doc = parse(await readFile(join(directory, paths[0]), 'utf8'));
  assert.equal(doc.jobs.route.name, 'Cheaper CI route [darwin-arm64/test]');
  const env = doc.jobs.route.steps.find((s) => s.id === 'route').env;
  assert.equal(env.CCI_POOL, 'darwin-arm64');
  assert.equal(env.CCI_DEFAULT, 'macos-latest');
  assert.deepEqual(JSON.parse(await readFile(join(directory, vendor, 'package.json'))), { type: 'module' });
  for (const file of sources) {
    const bytes = await readFile(new URL('../' + file, import.meta.url));
    assert.deepEqual(await readFile(join(directory, vendor, file)), bytes);
  }
  const event = join(directory, 'event.json');
  const output = join(directory, 'output');
  const repository = { full_name: 'a/repo', private: true, default_branch: 'stable' };
  await writeFile(event, JSON.stringify({ repository }));
  execFileSync(process.execPath, [router], {
    cwd: directory,
    env: {
      GITHUB_EVENT_PATH: event,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: 'a/repo',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/stable',
      GITHUB_RUN_ID: '123',
      GITHUB_RUN_ATTEMPT: '1',
      CCI_POOL: env.CCI_POOL,
      CCI_DEFAULT: env.CCI_DEFAULT,
    },
  });
  const result = await readFile(output, 'utf8');
  assert.match(result, /^runner=macos-latest$/m);
  assert.match(result, /^reason=no-read-token$/m);
});

test('refuses invalid pools, paths and labels before changing the checkout', async (t) => {
  const { directory } = await fixture(t);
  for (const params of [
    { workflow: '../test.yml' },
    { workflow: '/tmp/file.yaml' },
    { pool: "linux-x64'\nfoo: bar" },
    { defaultLabel: 'self-hosted' },
    { defaultLabel: 'cci-1' },
    { defaultLabel: '${{ secrets.TOKEN }}' },
  ])
    await assert.rejects(initWorkflow({ directory, ...params }));
  assert.deepEqual(await readdir(directory), []);
});

test('does not overwrite prior work or leave a partial bundle on conflict', async (t) => {
  const { directory } = await fixture(t);
  const existing = join(directory, workflow);
  await mkdir(join(directory, '.github/workflows'), { recursive: true });
  await writeFile(existing, 'keep');
  await assert.rejects(initWorkflow({ directory }), /overwrite/);
  assert.equal(await readFile(existing, 'utf8'), 'keep');
  assert.deepEqual(await readdir(join(directory, '.github')), ['workflows']);
  await initWorkflow({ directory, workflow: 'separate.yml' });
  await writeFile(join(directory, router), 'user edits');
  await assert.rejects(initWorkflow({ directory, workflow: 'other.yml' }), /overwrite/);
  assert.equal(await readFile(join(directory, router), 'utf8'), 'user edits');
  assert.deepEqual((await readdir(join(directory, '.github/workflows'))).sort(), [
    'cheaper-ci.yml',
    'separate.yml',
  ]);
});

test(
  'rejects destination symlinks and leaves external files alone',
  { skip: process.platform === 'win32' },
  async (t) => {
    for (const link of ['.github', '.github/workflows', vendor, workflow]) {
      const { directory, outside } = await fixture(t);
      const target = join(outside, 'file');
      await writeFile(target, 'keep');
      await mkdir(join(directory, link, '..'), { recursive: true });
      await symlink(link === workflow ? target : outside, join(directory, link));
      await assert.rejects(initWorkflow({ directory }), /Refusing/);
      assert.deepEqual(await readdir(outside), ['file']);
      assert.equal(await readFile(target, 'utf8'), 'keep');
    }
  },
);

test('the pilot can be restricted to manual runs, including on a custom cloud label', async (t) => {
  const { directory } = await fixture(t);
  await initWorkflow({ directory, manual: true, defaultLabel: 'ubuntu-24.04' });
  const doc = parse(await readFile(join(directory, workflow), 'utf8'));
  assert.deepEqual(doc.on, { workflow_dispatch: null });
  assert.match(doc.jobs.test['runs-on'], /\|\| 'ubuntu-24\.04'/);
  assert.equal(doc.jobs.route.steps.find((s) => s.id === 'route').env.CCI_DEFAULT, 'ubuntu-24.04');
});
