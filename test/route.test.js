import test from 'node:test';
import assert from 'node:assert/strict';
import { route, ticket } from '../src/route.js';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const input = {
  repo: 'acme/app',
  pool: 'linux-x64',
  runId: 100,
  attempt: 1,
  event: 'push',
  ref: 'refs/heads/main',
  headRepo: 'acme/app',
  defaultBranch: 'main',
  isPrivate: true,
};
const { name } = ticket(input),
  label = name + '-1a2b3c4d5e6f7890';
const worker = { name, status: 'online', busy: false, labels: [{ name: label }] };

test('a ready worker must have a fresh unique label matching this pool, job and attempt', async () => {
  for (const event of ['push', 'workflow_dispatch']) {
    const result = await route({ ...input, event }, { request: async () => ({ runners: [worker] }) });
    assert.equal(result.local, true);
    assert.equal(result.runner, label);
    assert.equal(result.estimatedUsd, null);
  }
  for (const change of [
    { attempt: 0 },
    { key: '../../bad' },
    { runId: NaN },
    { pool: 'any' },
    { waitSeconds: 91 },
  ]) {
    await assert.rejects(route({ ...input, ...change }));
  }
});

test('all PRs, fork heads, branch lookalikes and public repositories stay hosted without a runner lookup', async () => {
  let calls = 0;
  for (const change of [
    { event: 'pull_request' },
    { event: 'pull_request_target' },
    { headRepo: 'other/app' },
    { isPrivate: false },
    { ref: 'refs/heads/Main' },
    { ref: 'refs/tags/main' },
    { ref: 'refs/heads/dev' },
    { event: 'schedule' },
  ]) {
    assert.equal(
      (
        await route(
          { ...input, ...change },
          {
            request: async () => {
              calls++;
            },
          },
        )
      ).reason,
      'cloud-policy',
    );
  }
  assert.equal(calls, 0);
  assert.equal((await route(input)).reason, 'no-read-token');
});

test('invalid registrations, busy workers and unavailable lookups select cloud capacity', async () => {
  for (const [response, reason] of [
    [{ runners: [worker, worker] }, 'ambiguous-registration'],
    [{ runners: [{ ...worker, ephemeral: false }] }, 'persistent-runner'],
    [{ runners: [{ ...worker, busy: true }] }, 'local-busy'],
    [{ runners: [{ ...worker, labels: {} }] }, 'wrong-label'],
    [
      { runners: [{ ...worker, labels: [{ name: 'cci-100-2-linux-x64-test-1a2b3c4d5e6f7890' }] }] },
      'wrong-label',
    ],
    [{ runners: [{ ...worker, labels: worker.labels.concat(worker.labels) }] }, 'wrong-label'],
    [{ runners: {} }, 'lookup-unavailable'],
    [null, 'lookup-unavailable'],
  ]) {
    const result = await route(input, {
      request: async () => {
        if (!response) throw new Error('secret');
        return response;
      },
    });
    assert.equal(result.reason, reason);
    assert.equal(result.runner, 'ubuntu-latest');
    assert.equal(result.local, false);
    assert.ok(!JSON.stringify(result).includes('secret'));
  }
});

test('timeouts include the final GitHub call and late responses cannot claim a local job', async () => {
  let clock = 0;
  const budgets = [];
  const opts = {
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    request: async (method, path, body, budget) => {
      budgets.push(budget);
      if (clock === 0) return { runners: [{ ...worker, status: 'offline' }] };
      clock += budget + 1;
      return { runners: [worker] };
    },
  };
  assert.equal((await route({ ...input, waitSeconds: 0 }, opts)).reason, 'no-ready-runner');
  assert.equal((await route({ ...input, waitSeconds: 3 }, opts)).reason, 'no-ready-runner');
  assert.deepEqual(budgets, [3000, 500]);
});

test('a missing worker overflows to the lowest priced compatible offer under the deadline', async () => {
  let clock = 0;
  const opts = {
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
    request: async () => ({ runners: [{ ...worker, name: 'other' }] }),
  };
  const offers = [
    { label: 'standard', perMinute: 0.006 },
    { label: 'fast', perMinute: 0.013, speed: 2 },
  ];
  const result = await route({ ...input, offers, markupPercent: 15 }, opts);
  assert.equal(clock, 20000);
  assert.equal(result.runner, 'standard');
  assert.equal(result.estimatedUsd, 0.0345);
  assert.equal((await route({ ...input, offers, deadlineSeconds: 200 }, opts)).runner, 'fast');
});

test('the workflow adapter exposes a one-use label only to the downstream job', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cci-adapter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_EVENT_PATH: join(dir, 'event'),
    GITHUB_REPOSITORY: input.repo,
    GITHUB_RUN_ID: '100',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_REF: input.ref,
    GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    CCI_RUNNERS_READ: 'secret-fixture',
  };
  await writeFile(
    env.GITHUB_EVENT_PATH,
    JSON.stringify({ repository: { full_name: input.repo, default_branch: 'main', private: true } }),
  );
  const preload = join(dir, 'mock.mjs');
  await writeFile(
    preload,
    'globalThis.fetch = async () => Response.json(' + JSON.stringify({ runners: [worker] }) + ');',
  );
  const output = execFileSync(process.execPath, ['--import', preload, 'routing/index.js'], {
    env,
    encoding: 'utf8',
  });
  const fields = await readFile(env.GITHUB_OUTPUT, 'utf8');
  assert.ok(fields.includes('runner=' + label + '\n'));
  assert.match(fields, /^attempt=1$/m);
  const logs = output + (await readFile(env.GITHUB_STEP_SUMMARY, 'utf8'));
  assert.ok(!logs.includes(label));
  assert.ok(!(logs + fields).includes('secret-fixture'));
});
