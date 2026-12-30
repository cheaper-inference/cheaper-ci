import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTimings, planShards } from '../src/shards.js';

const files = (...durations) => durations.map((seconds, i) => ({ path: `${i}.test.ts`, seconds }));

test('picks the cheapest layout meeting the deadline, including repeated setup', () => {
  const plan = planShards({
    files: files(80, 50, 30, 20),
    setupSeconds: 10,
    targetSeconds: 110,
    currentShards: 4,
  });
  assert.equal(plan.meetsTarget, true);
  assert.deepEqual(plan.recommended, {
    count: 2,
    wallSeconds: 110,
    runnerSeconds: 200,
    billedSeconds: 200,
  });
  assert.deepEqual(plan.current, { count: 4, wallSeconds: 90, runnerSeconds: 220, billedSeconds: 220 });
  assert.deepEqual(plan.matrix.include, [
    { shard: 1, files: ['0.test.ts', '3.test.ts'], seconds: 110 },
    { shard: 2, files: ['1.test.ts', '2.test.ts'], seconds: 90 },
  ]);
});

test('bills each job separately and chooses faster layouts on equal charges', () => {
  const plan = planShards({
    files: files(35, 35, 35),
    setupSeconds: 1,
    targetSeconds: 80,
    billingSeconds: 60,
  });
  assert.deepEqual(
    plan.choices.map((x) => x.billedSeconds),
    [120, 180, 180],
  );
  assert.equal(plan.recommended.count, 3);
  assert.equal(plan.current, null);
  const exact = planShards({
    files: files(0.1, 0.2),
    setupSeconds: 0,
    targetSeconds: 0.3,
    billingSeconds: 0.3,
  });
  assert.equal(exact.recommended.count, 1);
  assert.equal(exact.recommended.billedSeconds, 0.3);
});

test('reports a missed deadline and selects the fastest feasible layout within the shard cap', () => {
  const plan = planShards({ files: files(40, 35, 30), maxShards: 2, targetSeconds: 10, currentShards: 3 });
  assert.equal(plan.meetsTarget, false);
  assert.equal(plan.recommended.count, 2);
  assert.equal(plan.recommended.wallSeconds, 85);
  assert.equal(plan.current.wallSeconds, 60);
  assert.equal(plan.choices.length, 2);
});

test('preserves every file once, produces no empty jobs and has stable tie breaks', () => {
  for (let n = 1; n <= 30; n++) {
    const timings = files(...Array.from({ length: n }, (_, i) => (i * 2) % 7));
    const options = { files: timings, maxShards: 12, targetSeconds: 8, setupSeconds: 1 };
    const plan = planShards(options);
    assert.equal(plan.choices.length, Math.min(n, 12));
    assert.deepEqual(plan, planShards({ ...options, files: timings.toReversed() }));
    assert.ok(plan.matrix.include.every((job) => job.files.length));
    assert.deepEqual(
      plan.matrix.include.flatMap((job) => job.files).sort(),
      timings.map((f) => f.path).sort(),
    );
    assert.equal(
      plan.matrix.include.reduce((sum, job) => sum + job.seconds, 0),
      plan.recommended.runnerSeconds,
    );
  }
});

test('normalizes report workspace paths and converts milliseconds to seconds', () => {
  assert.deepEqual(
    parseTimings(
      {
        testResults: [
          { name: '/workspace/my app/a.test.js', startTime: 100, endTime: 1345 },
          { name: './e2e/b.test.js', perfStats: { start: 100, end: 100 } },
          { name: 'c.test.js', perfStats: { runtime: 30 } },
        ],
      },
      '/workspace/my app',
    ),
    [
      { path: 'a.test.js', seconds: 1.245 },
      { path: 'e2e/b.test.js', seconds: 0 },
      { path: 'c.test.js', seconds: 0.03 },
    ],
  );
  assert.deepEqual(parseTimings([{ path: 'C:\\project\\spec\\foo bar.ts', seconds: 1 }], 'C:\\project'), [
    { path: 'spec/foo bar.ts', seconds: 1 },
  ]);
});

test('rejects broken, missing or duplicate report data instead of dropping files', () => {
  for (const data of [
    null,
    [],
    { testResults: [] },
    [{}],
    files(-1),
    files(Infinity),
    files('9'),
    files(null),
    { testResults: [{ name: 'missing-time' }] },
    { testResults: [{ name: 'negative', startTime: 10, endTime: 2 }] },
    [
      { path: './test.js', seconds: 0 },
      { path: 'test.js', seconds: 4 },
    ],
  ]) {
    assert.throws(() => parseTimings(data));
  }
  for (const path of [
    '',
    '..',
    'a/../../b',
    '/different/checkout/test.js',
    '--foo',
    'a\nb',
    'a\0b',
    './',
  ]) {
    assert.throws(() => parseTimings([{ path, seconds: 10 }], '/workspace'));
  }
});

test('requires a valid target, setup, rounding interval and shard counts', () => {
  for (const invalid of [
    { targetSeconds: 0 },
    { targetSeconds: undefined },
    { setupSeconds: -1 },
    { billingSeconds: 0 },
    { maxShards: 0 },
    { maxShards: 257 },
    { currentShards: 2.5 },
  ]) {
    assert.throws(() => planShards({ files: files(3), targetSeconds: 10, ...invalid }));
  }
});
