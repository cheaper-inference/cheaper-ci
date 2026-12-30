import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { poolCommand, poolConfig } from '../src/pool.js';
import { initWorkflow } from '../src/init.js';
import { receipt } from '../src/receipt.js';
import { createSlots } from '../src/slots.js';

const repo = 'org/pilot',
  name = 'cci-1234567890abcdefabcd',
  jitConfig = 'aGVsbG8=';
const input = { repo, name, jitConfig, max: 4, active: 0 };
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'cci-pool-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state = join(base, 'state');
  const info = { repo, localSlots: 1, platform: process.platform + '-' + process.arch };
  const file = join(base, 'operator.json');
  await writeFile(file, JSON.stringify(info), { mode: 0o600 });
  const config = async () => ({ localSlots: 1, cloudSlots: 1, timeoutSeconds: 60 });
  return { base, state, info, file, context: { state, config, signal: new AbortController().signal } };
}

test('scale set pilot has no separate hosted routing job, checkout token or vendored scripts', async (t) => {
  const { base } = await fixture(t);
  const files = await initWorkflow({ directory: base, scaleSet: true });
  assert.deepEqual(files, ['.github/workflows/cheaper-ci.yml']);
  const yaml = parse(await readFile(join(base, files[0]), 'utf8'));
  assert.deepEqual(yaml.on, { workflow_dispatch: null });
  assert.deepEqual(Object.keys(yaml.jobs), ['test']);
  assert.equal(yaml.jobs.test['runs-on'], 'cheaper-ci');
  assert.doesNotMatch(JSON.stringify(yaml), /secrets\.|needs\.route/);
  assert.deepEqual(await readdir(join(base, '.github')), ['workflows']);
  await assert.rejects(initWorkflow({ directory: base, scaleSet: true }), /overwrite/);
});

test('operator policy rejects mismatched repositories, unsafe config, bad limits and cross-platform jobs', async (t) => {
  const { file, info } = await fixture(t);
  const config = await poolConfig(repo, file);
  assert.equal(config.cloudSlots, 0);
  assert.equal(config.estimatedSeconds, 300);
  await assert.rejects(poolConfig('org/other', file), /mismatch/);
  await assert.rejects(poolConfig(repo, './operator.json'), /absolute/);
  for (const extra of [
    { localSlots: -1 },
    { localSlots: 0 },
    { bogus: true },
    { providersFile: file },
    { providersFile: './relative', platform: 'linux-x64', localSlots: 0, cloudSlots: 1 },
    { providersFile: null, platform: 'linux-x64', localSlots: 0, cloudSlots: 1 },
    ...[0, -10, null, '100', true].map((estimatedSeconds) => ({ estimatedSeconds })),
    { platform: info.platform === 'linux-x64' ? 'darwin-arm64' : 'linux-x64' },
    { platform: 'darwin-arm64', localSlots: 0, cloudSlots: 1 },
  ]) {
    await writeFile(file, JSON.stringify({ ...info, ...extra }));
    await assert.rejects(poolConfig(repo, file));
  }
  await chmod(file, 0o666);
  await assert.rejects(poolConfig(repo, file), /trusted/);
});

test('remote policy loads only from an operator-owned absolute file for Linux workers', async (t) => {
  const { file, base } = await fixture(t);
  const providersFile = join(base, 'providers.json');
  const policy = {
    version: 1,
    policy: 'cheapest',
    providers: [{ id: 'reserve', driver: 'docker', sshHost: 'linux-box', perMinute: 0.003, slots: 1 }],
  };
  const config = {
    repo,
    providersFile,
    localSlots: 0,
    cloudSlots: 1,
    platform: 'linux-x64',
    estimatedSeconds: 30.5,
  };
  await writeFile(providersFile, JSON.stringify(policy), { mode: 0o600 });
  await writeFile(file, JSON.stringify(config));
  const options = await poolConfig(repo, file);
  assert.equal(options.providers.providers[0].id, 'reserve');
  assert.equal(options.estimatedSeconds, config.estimatedSeconds);
  await chmod(providersFile, 0o666);
  await assert.rejects(poolConfig(repo, file));
});

test('pool-capacity observes the combined max and enforces paused and busy conditions', async (t) => {
  const { context, state } = await fixture(t);
  const slots = await createSlots({ state, localSlots: 1, cloudSlots: 1 });
  const query = (change = {}) => poolCommand('pool-capacity', { ...input, ...change }, context);
  assert.deepEqual(await query(), { available: 2 });
  assert.deepEqual(await query({ active: 3 }), { available: 1 });
  const held = await slots.reserve();
  assert.deepEqual(await query(), { available: 1 });
  await writeFile(join(state, 'PAUSE'), '');
  assert.deepEqual(await query(), { available: 0 });
  await assert.rejects(poolCommand('pool-worker', input, context), /No worker/);
  await held.release();
});

async function proof(state, owner = repo) {
  return receipt({
    repo: owner,
    state,
    runId: 201,
    request: async () => ({
      jobs: [
        {
          id: 101,
          run_id: 201,
          run_attempt: 1,
          name: 'Test',
          labels: ['cheaper-ci'],
          runner_id: 55,
          runner_name: name,
          status: 'completed',
          conclusion: 'success',
          started_at: '2026-12-30T00:00:00Z',
          completed_at: '2026-12-30T00:01:00Z',
        },
      ],
    }),
  });
}

test('launches a disposable listener, conveys only JIT input, then matches GitHub assignment to the local host record', async (t) => {
  const { base, state, context } = await fixture(t);
  const template = join(base, 'template');
  await mkdir(join(template, 'bin'), { recursive: true });
  await writeFile(join(template, 'run.sh'), '#!/bin/sh\nexit 10\n', { mode: 0o700 });
  await writeFile(
    join(template, 'bin/Runner.Listener'),
    `#!/bin/sh
set -eu
test "$#" = 1
test "$1" = run
test "$ACTIONS_RUNNER_INPUT_JITCONFIG" = "${jitConfig}"
test -z "\${MODAL_TOKEN_SECRET:-}"`,
    { mode: 0o700 },
  );
  assert.equal((await proof(state)).verified, false);
  const result = await poolCommand('pool-worker', input, { ...context, install: async () => template });
  assert.equal(result.code, 0);
  assert.deepEqual(await readdir(join(state, 'slots')), []);
  assert.deepEqual(await readdir(join(state, 'jobs')), []);
  const record = await readFile(join(state, 'assignments', name + '.json'), 'utf8');
  assert.ok(!record.includes(jitConfig));
  assert.equal((await proof(state)).route, 'local');
  assert.equal((await proof(state, 'org/other')).verified, false);
});

test('when local slots are full, the provider only receives the worker input and a deadline', async (t) => {
  const { state, context } = await fixture(t);
  const slots = await createSlots({ state, localSlots: 1, cloudSlots: 1 });
  const held = await slots.reserve();
  const result = await poolCommand('pool-worker', input, {
    ...context,
    cloud: async (args) => {
      assert.deepEqual(args, { jitConfig, signal: context.signal, timeoutSeconds: 60 });
      return { code: 0 };
    },
  });
  assert.equal(result.code, 0);
  const report = await proof(state);
  assert.equal(report.provider, 'modal');
  assert.equal(report.route, 'cloud');
  assert.equal(report.estimatedUsd, null);
  assert.equal((await slots.inspect()).modal, 1);
  await held.release();
});

test('controller shutdown during runner download releases the installer lock and worker slot', async (t) => {
  const { state, context } = await fixture(t);
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
    throw new Error('download did not stop');
  });
  await assert.rejects(poolCommand('pool-worker', input, { ...context, signal: controller.signal }), {
    name: 'AbortError',
  });
  assert.deepEqual(await readdir(join(state, 'slots')), []);
  assert.deepEqual(await readdir(join(state, 'cache')), []);
});

// Use the actual config, slot locks, worker eligibility, and pricing code.
// Only the health probes and job executors are stand-ins.
async function remoteContext(t, policy = 'cheapest') {
  const { base, file, context } = await fixture(t);
  const providersFile = join(base, 'providers.json');
  const providers = [
    { id: 'reserve', driver: 'docker', sshHost: 'private-box', perMinute: 0.006, speed: 1.2 },
    { id: 'burst', driver: 'modal', perMinute: 0.024, speed: 3 },
    { id: 'standalone', driver: 'e2b', template: 'private-template', perMinute: 0, speed: 10 },
  ];
  await writeFile(providersFile, JSON.stringify({ version: 1, providers, policy }), { mode: 0o600 });
  await writeFile(
    file,
    JSON.stringify({
      repo,
      platform: 'linux-x64',
      providersFile,
      localSlots: 0,
      cloudSlots: 3,
      estimatedSeconds: 120,
      timeoutSeconds: 180,
    }),
  );
  const checked = new Set();
  const check = async (p) => {
    checked.add(p.id);
    return null;
  };
  const ctx = {
    ...context,
    config: (owner) => poolConfig(owner, file),
    slots: (options) => {
      assert.equal(options.signal, context.signal);
      return createSlots({ ...options, check });
    },
    install: assert.fail,
    local: assert.fail,
    cloud: assert.fail,
    docker: assert.fail,
  };
  assert.deepEqual(await poolCommand('pool-capacity', input, ctx), { available: 2 });
  assert.deepEqual(checked, new Set(['reserve', 'burst']));
  return ctx;
}

test('Docker competes with Modal for worker slots without exposing SSH settings in receipts', async (t) => {
  const ctx = await remoteContext(t);
  const result = await poolCommand('pool-worker', input, {
    ...ctx,
    docker: async (args) => {
      assert.deepEqual(args, {
        jitConfig,
        timeoutSeconds: 180,
        signal: ctx.signal,
        sshHost: 'private-box',
      });
      return { code: 0 };
    },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(await readdir(join(ctx.state, 'slots')), []);
  const file = join(ctx.state, 'assignments', name + '.json');
  const data = await readFile(file, 'utf8');
  const record = JSON.parse(data);
  const report = await proof(ctx.state);
  for (const value of [report, record]) {
    assert.equal(value.provider, 'docker');
    assert.equal(value.providerId, 'reserve');
    assert.equal(value.decisionReason, 'lowest-cost');
    assert.equal(value.estimatedUsd, 0.01);
    assert.equal(value.estimatedSeconds, 100);
    assert.doesNotMatch(JSON.stringify(value), /private-|sshHost|aGVsbG8/);
  }
  assert.equal(report.verified, true);
  assert.equal(report.route, 'cloud');
  assert.equal(report.seconds, 60);
  assert.equal(report.billedSeconds, null);
  assert.match(report.notes.join(' '), /before launch/);
  await chmod(file, 0o666);
  assert.equal((await proof(ctx.state)).verified, false);
  await chmod(file, 0o600);

  for (const change of [
    { provider: 'e2b' },
    { provider: 'local' },
    { providerId: 'local' },
    { providerId: 'raw@private-box' },
    { providerId: undefined },
    { decisionReason: 'private-value' },
    { estimatedSeconds: 0 },
    { estimatedUsd: -1 },
    { estimatedUsd: '0.01' },
  ]) {
    await writeFile(file, JSON.stringify({ ...record, ...change }));
    const unverified = await proof(ctx.state);
    assert.equal(unverified.verified, false);
    assert.equal(unverified.estimatedUsd, null);
    assert.doesNotMatch(JSON.stringify(unverified), /private-/);
  }
});

test('ranked Modal dispatch keeps the selected estimate separate from actual runtime', async (t) => {
  const ctx = await remoteContext(t, 'fastest');
  const result = await poolCommand('pool-worker', input, {
    ...ctx,
    cloud: async (args) => {
      assert.deepEqual(args, { jitConfig, timeoutSeconds: 180, signal: ctx.signal });
      return { code: 0 };
    },
  });
  assert.equal(result.code, 0);
  const report = await proof(ctx.state);
  assert.equal(report.provider, 'modal');
  assert.equal(report.providerId, 'burst');
  assert.equal(report.decisionReason, 'fastest');
  assert.equal(report.estimatedUsd, 0.016);
  assert.equal(report.estimatedSeconds, 40);
  assert.equal(report.seconds, 60);
  assert.deepEqual(await readdir(join(ctx.state, 'slots')), []);
});

test('unsupported or inconsistent remote leases never fall through to a local worker', async (t) => {
  const ctx = await remoteContext(t);
  for (const [type, id, driver] of [
    ['e2b', 'standalone', 'e2b'],
    ['docker', 'different-box', 'docker'],
    ['modal', 'burst', 'docker'],
  ]) {
    const release = t.mock.fn(async () => {});
    const options = await ctx.config(repo);
    const provider = options.providers.providers.find((p) => p.driver === type);
    const decision = { reason: 'lowest-cost', selected: { id, driver, estimatedUsd: 0, seconds: 100 } };
    const slots = async () => ({ reserve: async () => ({ type, provider, decision, release }) });
    await assert.rejects(poolCommand('pool-worker', input, { ...ctx, slots }), /Invalid remote/);
    assert.equal(release.mock.callCount(), 1);
  }
});

test('a failed remote launch releases both leases without dispatching to a second provider', async (t) => {
  const ctx = await remoteContext(t);
  const abort = async () => {
    throw new Error('launch failed');
  };
  await assert.rejects(poolCommand('pool-worker', input, { ...ctx, docker: abort }), /launch failed/);
  assert.deepEqual(await readdir(join(ctx.state, 'slots')), []);
});
