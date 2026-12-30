import assert from 'node:assert/strict';
import test from 'node:test';
import { compareHistory } from '../src/compare.js';

const snapshot = (...runs) => ({ repo: 'example/app', workflow: 'ci.yml', runs });
function run(id, start, duration, conclusion = 'success', jobs = [duration]) {
  const iso = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  return {
    id,
    run_attempt: 1,
    conclusion,
    created_at: iso(start),
    updated_at: iso(start + duration),
    jobs: jobs.map((seconds) => ({
      name: 'Test',
      conclusion,
      started_at: iso(start),
      completed_at: iso(start + seconds),
    })),
  };
}

test('compares wall and runner time separately, uses all eligible first attempts for rates and preserves inputs', () => {
  const baseline = snapshot(
    run(2, 60, 90),
    run(1, 0, 120, 'success', [120, 60]),
    run(3, 40, 10, 'failure'),
  );
  const followup = snapshot(run(4, 200, 80, 'success', [80, 65]), run(5, 230, 40, 'cancelled'));
  const initial = structuredClone([baseline, followup]);
  const { before, after, delta, notes } = compareHistory(baseline, followup);
  assert.equal(before.count, 3);
  assert.equal(before.successes, 2);
  assert.equal(before.medianSeconds, 105);
  assert.equal(before.p90Seconds, 120);
  assert.equal(before.meanGreenRunnerSeconds, 135);
  assert.equal(after.cancelRatePct, 50);
  assert.deepEqual(delta, {
    medianSeconds: 25,
    p90Seconds: 40,
    meanGreenRunnerSeconds: -10,
    failureRatePoints: 33.33,
    cancelRatePoints: -50,
  });
  assert.match(notes.join(' '), /workload mix/i);
  assert.deepEqual([baseline, followup], initial);
});

test('rejects mismatched or unidentified snapshots, reused IDs, interleaved windows and reversed dates', () => {
  const one = snapshot(run(1, 0, 120), run(2, 30, 10));
  const two = snapshot(run(3, 200, 30));
  for (const attrs of [{ repo: 'other/app' }, { workflow: 'lint.yml' }, { repo: undefined }]) {
    assert.throws(() => compareHistory(one, { ...two, ...attrs }), /same repository and workflow/);
  }
  assert.throws(() => compareHistory(one, snapshot(run('2', 200, 10))), /run IDs/);
  assert.throws(() => compareHistory(one, snapshot(run(3, 60, 5))), /overlap or are reversed/);
  assert.throws(() => compareHistory(two, one), /overlap or are reversed/);
  assert.throws(() => compareHistory(one, snapshot()), /no eligible first attempts/);
});

test('withholds unavailable green timings and propagates exclusions', () => {
  const baseline = snapshot(run(1, 0, 40, 'failure'), { ...run(2, 10, 20), run_attempt: 2 });
  const followup = snapshot(run(3, 50, 30));
  followup.warnings = ['Some logs were unavailable.'];
  const { before, after, delta, notes } = compareHistory(baseline, followup);
  assert.equal(before.count, 1);
  assert.equal(before.failureRatePct, 100);
  assert.equal(before.medianSeconds, null);
  assert.equal(after.p90Seconds, 30);
  assert.equal(delta.failureRatePoints, 100);
  assert.equal(delta.p90Seconds, null);
  assert.equal(delta.meanGreenRunnerSeconds, null);
  assert.match(notes.join(' '), /Excluded 1/);
  assert.match(notes.join(' '), /Some logs were unavailable/);
});

test('partial job times cannot lower the measured compute estimate', () => {
  const partial = run(2, 120, 30, 'success', [10, 20]);
  delete partial.jobs[1].completed_at;
  const { after, delta } = compareHistory(snapshot(run(1, 0, 50)), snapshot(partial));
  assert.equal(delta.medianSeconds, 20);
  assert.equal(after.meanGreenRunnerSeconds, null);
  assert.equal(delta.meanGreenRunnerSeconds, null);
});
