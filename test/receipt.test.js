import test from 'node:test';
import assert from 'node:assert/strict';
import { receipt } from '../src/receipt.js';
import { ticket } from '../src/route.js';

const options = { repo: 'example/app', runId: 123, attempt: 2, pool: 'linux-x64', key: 'test' };
const slot = ticket(options);
const job = {
  id: 999,
  run_id: 123,
  run_attempt: 2,
  name: 'Test',
  status: 'completed',
  conclusion: 'success',
  runner_id: 89,
  runner_name: slot.name,
  labels: [slot.name + '-0123456789abcdef'],
  started_at: '2026-12-02T10:00:00Z',
  completed_at: '2026-12-02T10:01:01Z',
};
const cloud = { runner_name: 'private-host-id', labels: ['compute-4'] };
const offers = [{ label: 'compute-4', provider: 'Example', perMinute: 0.1, speed: 3, queueSeconds: 140 }];
const lookup = (change = {}, extra = {}) =>
  receipt({
    ...options,
    request: async () => ({ jobs: [{ ...job, ...change }], total_count: 1 }),
    ...extra,
  });

test('checks the right run attempt and finds the downstream assignment on another page', async () => {
  const paths = [];
  const result = await receipt({
    ...options,
    request: async (method, path) => {
      assert.equal(method, 'GET');
      paths.push(path);
      return { jobs: paths.length === 1 ? [{ name: slot.jobName }] : [job], total_count: 2 };
    },
  });
  assert.deepEqual(
    paths,
    [1, 2].map((page) => '/repos/example/app/actions/runs/123/attempts/2/jobs?per_page=100&page=' + page),
  );
  assert.equal(result.verified, true);
  assert.equal(result.route, 'local');
  assert.equal(result.seconds, 61);
  assert.equal(result.billedSeconds, null);
  assert.equal(result.estimatedUsd, null);
  assert.equal(result.jobId, 999);
  assert.equal('runner_name' in result, false);
});

test('prices the actual cloud label and measured failed runtime, excluding queue time and speed estimates', async () => {
  const rates = [
    { label: 'other', perMinute: 0 },
    { ...offers[0], available: false },
  ];
  const result = await lookup({ ...cloud, conclusion: 'failure' }, { offers: rates, markupPercent: 25 });
  assert.equal(result.route, 'cloud');
  assert.equal(result.verified, true);
  assert.equal(result.conclusion, 'failure');
  assert.equal(result.provider, 'Example');
  assert.equal(result.seconds, 61);
  assert.equal(result.billedSeconds, 120);
  assert.equal(result.baseUsd, 0.2);
  assert.equal(result.markupUsd, 0.05);
  assert.equal(result.estimatedUsd, 0.25);
  assert.doesNotMatch(JSON.stringify(result), /private-host-id/);
  const precise = await lookup(cloud, { offers: [{ ...offers[0], roundSeconds: 1 }] });
  assert.equal(precise.billedSeconds, 61);
});

test('built-in cloud labels without a configured rate have no cost estimate', async () => {
  const result = await lookup({ ...cloud, labels: ['ubuntu-latest'] }, { offers });
  assert.equal(result.route, 'cloud');
  assert.equal(result.estimatedUsd, null);
  assert.equal(result.billedSeconds, null);
  assert.equal(result.markupUsd, null);
});

test('rejects missing, inconsistent or ambiguous assignment evidence without leaking runner names', async () => {
  for (const change of [
    { run_id: 121 },
    { run_attempt: 3 },
    { runner_id: null },
    { runner_name: null },
    { runner_name: 'private-host-id' },
    { runner_name: slot.name + '-other' },
    { labels: [slot.name + '-bad'] },
    { labels: ['compute-4'] },
    { labels: [] },
    { labels: ['compute-4', 'linux'] },
    { labels: null },
    { ...cloud, labels: ['other-unknown'] },
    { ...cloud, labels: ['self-hosted'] },
    { status: 'in_progress' },
    { conclusion: 'skipped' },
    { started_at: null },
    { started_at: job.completed_at },
    { completed_at: 'invalid' },
  ]) {
    const result = await lookup(change, { offers });
    assert.equal(result.route, 'unknown');
    assert.equal(result.verified, false);
    assert.equal(result.estimatedUsd, null);
    assert.doesNotMatch(JSON.stringify(result), /private-host-id/);
  }
});

test('a partial response, no job, duplicates across pages or a failed lookup stay unverified', async () => {
  for (const request of [
    async () => ({ jobs: [], total_count: 0 }),
    async () => ({ jobs: null }),
    async () => ({ jobs: [job], total_count: 2 }),
    async (_, path) => ({ jobs: path.endsWith('1') ? [job] : [], total_count: 2 }),
    async () => {
      throw new Error('private-value');
    },
  ]) {
    const result = await receipt({ ...options, request });
    assert.equal(result.verified, false);
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
  }
});

test('invalid job names, route identity and ambiguous rate settings fail before API calls', async () => {
  let calls = 0;
  for (const change of [
    { runId: -1 },
    { repo: 'owner/..' },
    { jobName: slot.jobName },
    { jobName: 'Test\n' },
    { offers: [...offers, ...offers] },
    { markupPercent: -1 },
  ])
    await assert.rejects(receipt({ ...options, ...change, request: () => calls++ }));
  assert.equal(calls, 0);
});
