import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/audit.js';
import { html } from '../src/report.js';
import { hardwareOptions } from '../src/hardware.js';

const at = (sec) => new Date(sec * 1000).toISOString();
const job = (name, sec) => ({
  name,
  labels: ['linux'],
  started_at: at(1),
  completed_at: at(sec + 1),
  conclusion: 'success',
});
const run = (id, sec, jobs) => ({
  id,
  created_at: at(0),
  updated_at: at(sec),
  conclusion: 'success',
  jobs,
  run_attempt: 1,
});
const rates = { linux: { perMinute: 0.05, roundSeconds: 60 } };

test('separates runner time, elapsed time, fallback share and per-job prices', () => {
  const history = {
    runs: [
      {
        ...run(2, 80, [
          job('Test (shard 1/2)', 61),
          job('Test (shard 2/2)', 39),
          job('Lint, Test and Build', 2),
        ]),
        fallback: 'a.svg',
      },
      run(1, 26, [job('test', 25)]),
      { ...run(3, 10, [job('test', 7)]), conclusion: 'cancelled' },
      { ...run(4, 70, [job('test', 61)]), run_attempt: 2 },
      run(1, 26, [job('test', 25)]),
    ],
  };
  const { stats: s, fallback: f, groups } = analyze(history, { rates });
  assert.equal(s.count, 3);
  assert.equal(s.successes, 2);
  assert.equal(s.medianSeconds, 53);
  assert.equal(s.p90Seconds, 80);
  assert.equal(s.runnerSeconds, 134);
  assert.equal(s.testSeconds, 125);
  assert.equal(s.estimatedUsd, 0.3);
  assert.equal(s.cancelledSeconds, 7);
  assert.equal(groups[0].jobs, 2);
  assert.equal(f.testShare, 80);
  assert.equal(f.paths[0].path, 'a.svg');
  assert.equal(f.otherMedianSeconds, 26);
});

test('unavailable or ambiguous data never becomes a claim of free compute', () => {
  for (const j of [
    { ...job('Build', 10), labels: ['unknown'] },
    { ...job('Test', 10), started_at: null },
  ]) {
    const a = analyze({ runs: [run(1, 20, [j])] }, { rates });
    assert.equal(a.stats.estimatedUsd, null);
    assert.ok(a.warnings.length > 0);
  }
  assert.equal(analyze({ runs: [] }, { rates }).stats.medianSeconds, null);
  assert.equal(analyze({ runs: [run(1, 20, [])] }, { rates }).stats.estimatedUsd, null);
  assert.throws(() => analyze({ runs: [] }, { rates: { a: { perMinute: -3 } } }));
});

test('untrusted report fields are escaped and the page uses no CDN', () => {
  const value = '"><script>alert(123)</script>';
  const history = {
    repo: value,
    workflow: value,
    warnings: [value],
    runs: [{ ...run(1, 40, [{ ...job(value, 38), labels: [value] }]), fallback: value }],
  };
  const report = { ...analyze(history), changes: [value] };
  const page = html(report, hardwareOptions(history));
  assert.equal(page.includes(value), false);
  assert.ok(page.includes('&lt;script&gt;'));
  assert.equal((page.match(/<script>/g) || []).length, 1);
  assert.ok(!page.includes('src="http'));
  assert.ok(!page.includes('href="https://github.com'));
});
