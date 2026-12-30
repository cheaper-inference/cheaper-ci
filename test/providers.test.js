import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseProviders, rankProviders, readProviders } from '../src/providers.js';
import { runProject } from '../src/run.js';
import { createSlots } from '../src/slots.js';

const example = resolve('examples/providers.json');
const modal = { id: 'accelerated', driver: 'modal', perMinute: 0.02 };
const docker = { id: 'spare', driver: 'docker', perMinute: 0.002, sshHost: 'private-host' };
const e2b = { id: 'standard', driver: 'e2b', perMinute: 0.01, template: 'private-template' };
const config = { version: 1, providers: [modal, docker, e2b] };
const ready = async () => null;
const cli = (...args) =>
  spawnSync(process.execPath, [resolve('bin/cheaper-ci.js'), ...args], {
    timeout: 12000,
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });

async function fixture(t, policy = config) {
  const base = await mkdtemp(join(tmpdir(), 'cci-route-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state = join(base, 'state'),
    file = join(base, 'providers.json'),
    root = join(base, 'project');
  await mkdir(root);
  await writeFile(join(root, 'source.js'), 'console.log("ok")');
  await writeFile(file, JSON.stringify(policy), { mode: 0o600 });
  return {
    state,
    file,
    root,
    options: { state, root, providers: file, slots: 0, cloud: 'auto', wait: 0, json: true },
  };
}

test('the same job moves from spare hardware to E2B to Modal as the deadline tightens', async () => {
  const policy = await readProviders(example);
  for (const [deadlineSeconds, driver, seconds, billedSeconds] of [
    [320, 'docker', 320, 360],
    [214, 'e2b', 214, 206],
    [155, 'modal', 155, 154],
  ]) {
    const d = rankProviders(policy, { durationSeconds: 300, deadlineSeconds });
    assert.equal(d.selected.driver, driver);
    assert.equal(d.selected.seconds, seconds);
    assert.equal(d.selected.billedSeconds, billedSeconds);
    assert.equal(d.reason, 'lowest-cost');
  }
  assert.equal(rankProviders(policy, { deadlineSeconds: 154 }).selected, null);
  assert.equal(rankProviders(policy, { policy: 'fastest', deadlineSeconds: 400 }).selected.driver, 'modal');
  assert.equal(rankProviders(policy, { maxEstimatedUsd: 0.033 }).selected, null);
  assert.equal(rankProviders(policy, { worker: true }).selected.driver, 'modal');
});

test('billing rounds up startup and compute, excludes queue delay, and respects strict price limits', async () => {
  const p = await parseProviders({
    version: 1,
    providers: [
      { ...modal, queueSeconds: 10, startupSeconds: 1, speed: 2, roundSeconds: 60 },
      { ...e2b, available: false },
    ],
  });
  const quote = rankProviders(p, { durationSeconds: 120, maxEstimatedUsd: 0.04 });
  assert.equal(quote.selected.seconds, 71);
  assert.equal(quote.selected.billedSeconds, 120);
  assert.equal(quote.selected.estimatedUsd, 0.04);
  assert.equal(quote.candidates[1].excluded, 'disabled');
  assert.equal(rankProviders(p, { durationSeconds: 120, maxEstimatedUsd: 0.039 }).selected, null);
  assert.equal(rankProviders(p, { durationSeconds: 120, deadlineSeconds: 70 }).selected, null);
  assert.throws(() => rankProviders(p, { durationSeconds: 0 }));
  assert.throws(() => rankProviders(p, { maxEstimatedUsd: NaN }));
  assert.throws(() => rankProviders(p, { policy: 'anything' }));
});

test('rejects ambiguous targets, invalid price fields, secrets, shell-like hostnames and templates', async () => {
  for (const invalid of [
    null,
    [],
    { ...config, version: 2 },
    { ...config, providers: [] },
    { ...config, maxEstimatedUsd: -1 },
    { ...config, deadlineSeconds: 0 },
    { ...config, policy: 'fast' },
    { ...config, secret: 'redact' },
    { ...config, providers: [docker, { ...docker, id: 'other', sshHost: 'PRIVATE-HOST' }] },
    { ...config, providers: [modal, { ...modal, id: 'other' }] },
    { ...config, providers: [modal, { ...docker, id: modal.id }] },
  ])
    await assert.rejects(parseProviders(invalid));
  for (const p of [
    { ...modal, id: 'local' },
    { ...modal, id: '../../x' },
    { ...modal, slots: 0 },
    { ...modal, slots: 33 },
    { ...modal, perMinute: undefined },
    { ...modal, perMinute: '0' },
    { ...modal, perMinute: -1 },
    { ...modal, driver: 'custom' },
    { ...modal, speed: 0 },
    { ...modal, queueSeconds: -1 },
    { ...modal, roundSeconds: 0.2 },
    { ...modal, available: 'false' },
    { ...modal, token: 'redact' },
    { ...e2b, template: '../path' },
    { ...docker, sshHost: '-oSomething' },
    { ...modal, sshHost: 'other' },
  ])
    await assert.rejects(parseProviders({ version: 1, providers: [p] }));
});

test('execution requires an explicit trusted operator file outside the project, previews have no side effects', async (t) => {
  const { state, root, file, options } = await fixture(t);
  const internal = join(root, 'providers.json');
  await writeFile(internal, JSON.stringify(config));
  await assert.rejects(runProject({ ...options, providers: internal }, ['node', '--version']), /outside/);
  await symlink(file, internal + '.link');
  await assert.rejects(readProviders(internal + '.link'));
  await chmod(file, 0o666);
  await assert.rejects(runProject(options, ['node', '--version']), /owned/);
  for (const changes of [{ cloud: undefined }, { cloud: 'modal' }, { providers: undefined }])
    await assert.rejects(runProject({ ...options, ...changes }, ['node', '--version']), /providers/);
  const result = await runProject({ ...options, 'dry-run': true }, ['node', '--version'], {
    check: assert.fail,
  });
  assert.equal(result.jobs[0].overflowPreview.selected.id, 'spare');
  assert.doesNotMatch(JSON.stringify(result), /private-host|private-template/);
  await assert.rejects(readdir(state), { code: 'ENOENT' });
});

test('offline CLI explains the winner, excludes standalone-only targets in worker mode and fails closed', () => {
  const show = (...args) => cli('route', '--providers', example, '--json', ...args);
  const first = show('--duration', '300');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).selected.driver, 'e2b');
  assert.equal(JSON.parse(show('--worker').stdout).selected.driver, 'modal');
  assert.equal(JSON.parse(show('--policy', 'fastest').stdout).reason, 'fastest');
  assert.doesNotMatch(first.stdout, /example-ci-host|ci-node/);
  const empty = show('--max-usd', '0');
  assert.equal(empty.status, 3);
  assert.equal(JSON.parse(empty.stdout).selected, null);
  assert.equal(show('--deadline', 'NaN').status, 1);
});

test('a free local slot never initiates provider probes or remote jobs', async (t) => {
  const { options } = await fixture(t);
  let probes = 0;
  const result = await runProject({ ...options, slots: 1 }, ['node', 'source.js'], {
    check: async () => {
      probes++;
      return null;
    },
  });
  assert.equal(result.status, 'success');
  assert.equal(result.jobs[0].executor, 'local');
  assert.equal(result.estimatedRemoteUsd, 0);
  assert.equal(probes, 0);
});

test('when local work finishes during a probe it reclaims the new job before remote dispatch', async (t) => {
  const { state } = await fixture(t);
  const other = await createSlots({ state, localSlots: 1 });
  const held = await other.reserve();
  const slots = await createSlots({
    state,
    localSlots: 1,
    cloudSlots: 1,
    providers: await parseProviders({ version: 1, providers: [docker] }),
    check: async () => {
      await held.release();
      return null;
    },
  });
  const chosen = await slots.reserve();
  assert.equal(chosen.type, 'local');
  await chosen.release();
  assert.deepEqual(await readdir(join(state, 'slots')), []);
});

test('concurrent processes cannot oversubscribe either a host or the shared overflow limit', async (t) => {
  const { state } = await fixture(t);
  const providers = await parseProviders(config);
  const pools = await Promise.all(
    Array.from({ length: 10 }, () =>
      createSlots({ state, localSlots: 0, cloudSlots: 2, providers, check: ready }),
    ),
  );
  const leases = (await Promise.all(pools.map((p) => p.reserve()))).filter(Boolean);
  assert.equal(leases.length, 2);
  assert.deepEqual(leases.map((l) => l.type).sort(), ['docker', 'e2b']);
  assert.equal((await pools[0].inspect()).remote, 0);
  await Promise.all(leases.map((l) => l.release()));
  assert.deepEqual(await readdir(join(state, 'slots')), []);
});

test('remote dispatch passes only the winning target, records the reasons and cleans up', async (t) => {
  const { options, state } = await fixture(t);
  for (const driver of ['docker', 'e2b', 'modal']) {
    const calls = [];
    const run = (kind) => async (args) => {
      calls.push(kind);
      assert.equal(args.template, kind === 'e2b' ? 'private-template' : undefined);
      assert.equal(args.sshHost, kind === 'docker' ? 'private-host' : undefined);
      assert.equal(await readFile(join(args.snapshot.path, 'source.js'), 'utf8'), 'console.log("ok")');
      return { code: 0 };
    };
    const result = await runProject(options, ['node', 'source.js'], {
      check: async (p) => (p.driver === driver ? null : 'missing-credentials'),
      local: assert.fail,
      cloud: run('modal'),
      e2b: run('e2b'),
      docker: run('docker'),
    });
    assert.deepEqual(calls, [driver]);
    assert.equal(result.cloudJobs, 1);
    assert.equal(result.status, 'success');
    const { routing } = result.jobs[0];
    assert.equal(routing.selected.driver, driver);
    assert.equal(routing.selected.estimatedUsd, result.estimatedRemoteUsd);
    assert.equal(routing.candidates.filter((c) => c.excluded === 'missing-credentials').length, 2);
    assert.doesNotMatch(JSON.stringify(result), /private-host|private-template/);
    assert.deepEqual(await readdir(join(state, 'slots')), []);
  }
});

test('remote-only jobs with no eligible provider fail without dispatch or implicit fallback', async (t) => {
  const { options } = await fixture(t, { ...config, maxEstimatedUsd: 0 });
  let probes = 0;
  const result = await runProject(options, ['node', 'source.js'], {
    check: async () => {
      probes++;
      return null;
    },
  });
  assert.equal(result.jobs[0].code, 75);
  assert.equal(result.jobs[0].routing.selected, null);
  assert.equal(result.cloudJobs, 0);
  assert.equal(probes, 0);
});

test('worker errors after dispatch never replay on a different host or expose private diagnostics', async (t) => {
  const { options, state } = await fixture(t);
  const calls = [];
  const fail = async () => {
    calls.push('docker');
    throw new Error('private-error');
  };
  const result = await runProject(options, ['node', 'source.js'], {
    check: ready,
    docker: fail,
    e2b: assert.fail,
    cloud: assert.fail,
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.cloudJobs, 1);
  assert.deepEqual(calls, ['docker']);
  assert.doesNotMatch(JSON.stringify(result), /private-error/);
  assert.deepEqual(await readdir(join(state, 'slots')), []);
});

test('a tight policy can admit the shorter job and a remote start limit applies across all drivers', async (t) => {
  const { options, root } = await fixture(t, { ...config, deadlineSeconds: 40 });
  const job = (estimatedSeconds) => ({ estimatedSeconds, steps: [['node', '--version']] });
  await writeFile(
    join(root, 'cheaper-ci.yml'),
    JSON.stringify({ version: 1, jobs: { long: job(60), short: job(10), extra: job(5) } }),
  );
  const calls = [];
  const result = await runProject({ ...options, 'cloud-slots': 2, 'max-cloud-jobs': 1 }, undefined, {
    check: ready,
    docker: async (args) => {
      calls.push(args.job.id);
      return { code: 0 };
    },
    e2b: assert.fail,
    cloud: assert.fail,
  });
  assert.deepEqual(calls, ['short']);
  assert.deepEqual(
    result.jobs.map((j) => j.code),
    [75, 0, 75],
  );
  assert.equal(result.jobs[0].routing.candidates[0].excluded, 'deadline');
  assert.match(result.jobs[2].error, /limit/);
});

test('generated interactive comparison uses the same ranking function and omits provider connection fields', async (t) => {
  const { file, root } = await fixture(t);
  const html = join(root, 'report.html');
  const res = cli(
    'route',
    '--providers',
    file,
    '--duration',
    '225',
    '--policy',
    'fastest',
    '--html',
    html,
    '--json',
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).preview, true);
  const page = await readFile(html, 'utf8');
  assert.ok(page.includes(rankProviders.toString()));
  assert.match(page, /script-src 'sha256-/);
  assert.match(page, /connect-src 'none'/);
  assert.doesNotMatch(page, /private-host|private-template|sshHost|E2B_API_KEY|MODAL_TOKEN/);
});

test('missing sandbox credentials exclude providers before any allocation', async (t) => {
  const { root, state, file } = await fixture(t, { version: 1, providers: [modal, e2b] });
  const result = cli(
    'run',
    '--cloud',
    'auto',
    '--slots',
    '0',
    '--root',
    root,
    '--state',
    state,
    '--providers',
    file,
    '--json',
    '--',
    'node',
    '--version',
  );
  assert.equal(result.status, 75, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.cloudJobs, 0);
  assert.equal(receipt.jobs[0].routing.selected, null);
  assert.deepEqual(
    receipt.jobs[0].routing.candidates.map((c) => c.excluded),
    ['missing-credentials', 'missing-credentials'],
  );
});
