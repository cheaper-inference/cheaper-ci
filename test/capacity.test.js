import assert from 'node:assert/strict';
import test from 'node:test';
import { simulateCapacity } from '../src/capacity.js';

const label = 'ubuntu-latest';
const iso = (s) => new Date(s * 1000).toISOString();
const job = (start, end) => ({
  started_at: iso(start),
  completed_at: iso(end),
  labels: [label],
  conclusion: 'success',
});
const run = (id, ...jobs) => ({ id, run_attempt: 1, conclusion: 'success', jobs });
const history = {
  repo: 'example/app',
  workflow: 'ci.yml',
  runs: [run(2, job(10, 12), job(6, 10)), run(1, job(0, 10), job(2, 8), job(4, 6))],
};

test('replays across runs in time order, with immediate overflow and slot reuse at job end', () => {
  const { totalJobs, observedPeak, observedSeconds, scenarios } = simulateCapacity(history, {
    label,
    slots: 3,
  });
  assert.equal(totalJobs, 5);
  assert.equal(observedPeak, 3);
  assert.equal(observedSeconds, 24);
  assert.deepEqual(scenarios, [
    { slots: 1, localJobs: 2, cloudJobs: 3, localSeconds: 12, offloadedSeconds: 12, cloudSeconds: 12 },
    { slots: 2, localJobs: 3, cloudJobs: 2, localSeconds: 18, offloadedSeconds: 18, cloudSeconds: 6 },
    { slots: 3, localJobs: 5, cloudJobs: 0, localSeconds: 24, offloadedSeconds: 24, cloudSeconds: 0 },
  ]);
});

test('speed changes local occupancy, not observed peak or cloud duration', () => {
  const fast = simulateCapacity(history, { label, speed: 2 });
  assert.equal(fast.scenarios.length, 6);
  assert.equal(fast.observedPeak, 3);
  assert.deepEqual(fast.scenarios[0], {
    slots: 1,
    localJobs: 3,
    cloudJobs: 2,
    localSeconds: 8,
    offloadedSeconds: 16,
    cloudSeconds: 8,
  });
  const slow = simulateCapacity(history, { label, speed: 0.5 });
  assert.equal(slow.scenarios[0].localSeconds, 20);
  assert.equal(slow.scenarios[0].localJobs, 1);
  assert.equal(slow.scenarios.at(-1).cloudSeconds, 0);
});

test('only successful jobs on first attempts with one exact label contribute', () => {
  const matching = run(
    1,
    job(0, 10),
    job(0, 0),
    { ...job(0, 4), conclusion: 'failure' },
    { ...job(0, 2), labels: [label, 'gpu'] },
    { ...job(0, 4), labels: ['ubuntu-latest-extra'] },
    { ...job(1, 2), completed_at: null },
  );
  matching.conclusion = 'failure';
  const trace = { runs: [matching, matching, { ...run(2, job(0, 3)), run_attempt: 2 }] };
  const sample = simulateCapacity(trace, { label });
  assert.equal(sample.totalJobs, 1);
  assert.equal(sample.observedSeconds, 10);
  assert.match(sample.notes.join(' '), /Excluded 2/);
});

test('validates choices and never treats an unmatched label as zero demand', () => {
  assert.throws(() => simulateCapacity(history), /label/);
  assert.throws(() => simulateCapacity(history, { label: 'windows-latest' }), /No timed/);
  for (const speed of [0, -1, NaN, Infinity])
    assert.throws(() => simulateCapacity(history, { label, speed }), /Speed/);
  for (const slots of [0, -1, 1.5, 257])
    assert.throws(() => simulateCapacity(history, { label, slots }), /Slots/);
});
