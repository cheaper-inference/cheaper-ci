import test from 'node:test';
import assert from 'node:assert/strict';
import { createDaemon, pendingTickets, supervise } from '../src/daemon.js';

const repo = 'example/app',
  pool = 'linux-x64',
  branch = 'main';
const repository = { full_name: repo, private: true, default_branch: branch };
const run = {
  id: 101,
  run_attempt: 1,
  event: 'push',
  status: 'in_progress',
  repository,
  head_repository: repository,
  head_branch: branch,
};
const job = {
  run_id: 101,
  run_attempt: 1,
  name: 'Cheaper CI route [linux-x64/test]',
  status: 'in_progress',
};
const host = {
  os: 'linux',
  arch: 'x64',
  cpus: 10,
  totalMemoryMb: 32768,
  freeMemoryMb: 26000,
  load: 0,
  freeDiskMb: 102400,
  idleSeconds: 500,
};

function fixture(overrides = {}) {
  const state = {
    clock: 0,
    paused: false,
    host,
    runs: [run],
    jobs: [job],
    launched: [],
    cleaned: [],
    log: [],
    calls: [],
  };
  const daemon = createDaemon({
    repo,
    pool,
    now: () => state.clock,
    paused: () => state.paused,
    log: (e) => state.log.push(e),
    probe: async () => state.host,
    request: async (method, path) => {
      state.calls.push(path);
      assert.equal(method, 'GET');
      if (path === '/repos/' + repo) return repository;
      if (path.includes('/workflows/')) return { workflow_runs: state.runs };
      if (path.includes('/jobs?')) return { jobs: state.jobs, total_count: state.total };
      if (path.endsWith('/runners/1')) return { id: 1, name: state.launched[0].name, busy: false };
      throw new Error('unexpected call');
    },
    start: async ({ name, label }) => {
      state.launched.push({ name, label });
      return {
        id: state.launched.length,
        done: new Promise(() => {}),
        cleanup: async () => {
          state.cleaned.push(name);
          if (state.failCleanup) throw new Error('offline');
        },
      };
    },
    ...overrides,
  });
  return { daemon, state };
}

test('the controller independently filters unsafe runs, ambiguous jobs and wrong attempts', () => {
  const tickets = (update = {}, jobs = [job]) =>
    pendingTickets({ ...run, ...update }, jobs, { repo, pool, branch });
  assert.equal(tickets()[0].name, 'cci-101-1-linux-x64-test');
  for (const change of [
    { event: 'pull_request' },
    { event: 'pull_request_target' },
    { head_branch: 'dev' },
    { head_repository: null },
    { repository: { ...repository, private: false } },
    { head_repository: { full_name: 'fork/app' } },
    { status: 'completed' },
    { run_attempt: 2 },
  ]) {
    assert.deepEqual(tickets(change), []);
  }
  assert.deepEqual(tickets({}, [job, job]), []);
  for (const change of [
    { status: 'queued' },
    { run_id: 102 },
    { name: 'Cheaper CI route [darwin-arm64/test]' },
    { name: 'Cheaper CI route [linux-x64/TEST]' },
  ]) {
    assert.deepEqual(tickets({}, [{ ...job, ...change }]), []);
  }
});

test('private workflow checks respect pause, free memory, architecture and missing pages', async () => {
  const { daemon, state } = fixture();
  state.paused = true;
  assert.equal((await daemon.tick()).reason, 'paused');
  assert.equal(state.calls.length, 0);
  state.paused = false;
  state.host = { ...host, freeMemoryMb: 800 };
  assert.equal((await daemon.tick()).reason, 'Insufficient free memory');
  state.host = { ...host, arch: 'arm64' };
  await assert.rejects(daemon.tick(), /Pool/);
  state.host = host;
  state.total = 101;
  assert.equal((await daemon.tick()).started, 0);
  assert.deepEqual(state.launched, []);
});

test('the host cannot overbook slots or issue two labels for repeated workflow results', async () => {
  const { daemon, state } = fixture({ sizing: { maxSlots: 2 } });
  state.runs = [run, run];
  assert.equal((await daemon.tick()).started, 1);
  state.jobs.push(
    { ...job, name: 'Cheaper CI route [linux-x64/docs]' },
    { ...job, name: 'Cheaper CI route [linux-x64/build]' },
  );
  assert.equal((await daemon.tick()).started, 1);
  assert.equal((await daemon.tick()).reason, 'All local slots busy');
  assert.equal(new Set(state.launched.map((s) => s.name)).size, 2);
  await daemon.shutdown();
  assert.equal(state.cleaned.length, 2);
  assert.equal(daemon.activeCount(), 0);
});

test('paused hosts retire idle workers, retry cleanup, and never create another copy of the spent ticket', async () => {
  const { daemon, state } = fixture();
  await daemon.tick();
  state.paused = true;
  state.failCleanup = true;
  state.clock = 180000;
  await daemon.tick();
  assert.equal(daemon.activeCount(), 1);
  assert.equal(state.log.at(-1).event, 'cleanup-error');
  state.failCleanup = false;
  state.clock += 30000;
  await daemon.tick();
  assert.equal(daemon.activeCount(), 0);
  state.paused = false;
  assert.equal((await daemon.tick()).started, 0);
  state.runs = [{ ...run, run_attempt: 2 }];
  state.jobs = [{ ...job, run_attempt: 2 }];
  assert.equal((await daemon.tick()).started, 1);
  assert.match(state.launched.at(-1).name, /^cci-101-2-/);
  await daemon.shutdown();
});

test('one failed registration frees the reservation and does not flood GitHub with retries', async () => {
  let count = 0;
  const { daemon, state } = fixture({
    start: async () => {
      count++;
      throw new Error('registration failed');
    },
  });
  await daemon.tick();
  await daemon.tick();
  assert.equal(count, 1);
  assert.equal(daemon.activeCount(), 0);
  assert.equal(state.log[0].event, 'registration-failed');
});

test('supervisor honors GitHub retry guidance without logging response content and shuts down on abort', async () => {
  const controller = new AbortController();
  let stopped = false;
  const log = [];
  const daemon = {
    tick: async () => {
      throw Object.assign(new Error('private response'), { status: 429, retryAfter: 45 });
    },
    shutdown: async () => {
      stopped = true;
    },
  };
  await supervise(daemon, {
    log: (s) => log.push(s),
    signal: controller.signal,
    wait: async (ms) => {
      assert.equal(ms, 45000);
      controller.abort();
    },
  });
  assert.deepEqual(log, [{ event: 'poll-failed', status: 429, retrySeconds: 45 }]);
  assert.equal(stopped, true);
});
