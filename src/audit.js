const sum = (values) => values.reduce((a, b) => a + b, 0);
const total = (rows) => sum(rows.map((row) => row.runnerSeconds));
const percent = (part, whole) => (whole ? Math.round((1000 * part) / whole) / 10 : null);
const testName = /\b(tests?|testing|vitest|jest|pytest|playwright|cypress|e2e|specs?)\b/i;
const shardName = /\s*\(?shard[ -]?(\d+)\s*(?:\/|of)\s*(\d+)\)?$/i;
const elapsed = (start, end) => {
  const n = (Date.parse(end) - Date.parse(start)) / 1000;
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const m = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2) : null;
}

export function duration(seconds) {
  if (seconds == null) return '—';
  const n = Math.round(seconds);
  if (n < 60) return n + 's';
  if (n >= 3600) return Math.floor(n / 3600) + 'h ' + Math.floor((n % 3600) / 60) + 'm';
  return Math.floor(n / 60) + 'm ' + String(n % 60).padStart(2, '0') + 's';
}

export function validateRates(rates) {
  if (!rates || typeof rates !== 'object' || Array.isArray(rates))
    throw new Error('Rates must be a JSON object keyed by runner label.');
  for (const [label, item] of Object.entries(rates)) {
    if (
      !label ||
      !Number.isFinite(item?.perMinute) ||
      item.perMinute < 0 ||
      !Number.isInteger(item.roundSeconds) ||
      item.roundSeconds < 1
    ) {
      throw new Error(
        'Each runner rate requires a nonnegative perMinute and positive integer roundSeconds.',
      );
    }
  }
}

function measureJob(job, rates) {
  const seconds = elapsed(job.started_at, job.completed_at);
  if (seconds == null) return null;
  const name = job.name || 'Unnamed job';
  const group = name.replace(shardName, '').trim() || name;
  const steps = (job.steps || []).filter((s) => s.conclusion !== 'skipped');
  // A final aggregate named "Lint, Test and Build" is not itself a test runner.
  const isTest =
    testName.test(group) &&
    (!/\b(?:build|lint)\b/i.test(group) || steps.some((s) => testName.test(s.name)));
  const labels = [...new Set(job.labels || [])].filter((key) => Object.hasOwn(rates, key));
  const rate = labels.length === 1 ? rates[labels[0]] : null;
  const usd = rate
    ? (Math.ceil(seconds / rate.roundSeconds) * rate.roundSeconds * rate.perMinute) / 60
    : null;
  return { name, group, isTest, seconds, usd, steps };
}

function insights(runs, green, fallback, groups) {
  const findings = [];
  if (fallback.count) {
    const ratio =
      fallback.testShare == null
        ? ''
        : ' and used ' + fallback.testShare + '% of successful test runner time';
    findings.push({
      title: 'Map unrecognized files to tests',
      detail:
        fallback.count +
        ' of ' +
        green.length +
        ' green runs ran the full suite after a file went unmapped' +
        ratio +
        '. Review ' +
        fallback.paths[0].path +
        ' first. Check proposed mappings against full runs before narrowing coverage.',
    });
  }
  const cancelled = runs.filter((r) => r.conclusion === 'cancelled');
  if (total(cancelled) > 0)
    findings.push({
      title: 'Check why runs were cancelled',
      detail:
        cancelled.length +
        ' cancelled runs used ' +
        duration(total(cancelled)) +
        ' of compute. Check for rapid pushes before starting expensive jobs. Cancellation alone does not prove wasted work.',
    });
  const stagger = green.map((r) => r.shardGap).filter((n) => n != null);
  if (median(stagger) >= 15)
    findings.push({
      title: 'Rebalance test files by duration',
      detail:
        'Median gap between shortest and longest test shards was ' +
        duration(median(stagger)) +
        ' across ' +
        stagger.length +
        ' runs. Use per-file timings with cheaper-ci shards to model alternatives.',
    });
  if (groups.length) {
    const job = groups[0];
    findings.push({
      title: 'Profile ' + job.name,
      detail:
        'This job group used ' +
        job.share +
        '% of green-run compute.' +
        (job.topStep ? ' Its largest recorded step was “' + job.topStep + '”.' : '') +
        ' Check the run timeline before assuming a faster job will shorten the workflow.',
    });
  }
  return findings;
}

export function analyze(history, { rates = {} } = {}) {
  validateRates(rates);
  if (!Array.isArray(history?.runs)) throw new Error('Expected a history snapshot with a runs array.');
  const runs = [],
    jobsByGroup = new Map(),
    warnings = [...(history.warnings || [])];
  let excluded = 0,
    incomplete = 0,
    unpriced = 0,
    cost = 0,
    untimedCancellations = 0,
    measuredJobs = 0;
  const seen = new Set();
  for (const raw of history.runs) {
    const wallSeconds = elapsed(raw.created_at, raw.updated_at);
    if (
      !/^\d+$/.test(String(raw.id)) ||
      seen.has(String(raw.id)) ||
      raw.run_attempt !== 1 ||
      !raw.conclusion ||
      wallSeconds == null ||
      !Array.isArray(raw.jobs)
    ) {
      excluded++;
      continue;
    }
    seen.add(String(raw.id));
    const jobs = [];
    for (const j of raw.jobs) {
      if (['skipped', 'neutral'].includes(j.conclusion) && !j.started_at) continue;
      if (j.conclusion === 'skipped') continue;
      const job = measureJob(j, rates);
      if (!job && j.conclusion === 'cancelled' && !j.steps?.length) {
        untimedCancellations++;
        continue;
      }
      if (!job) {
        incomplete++;
        continue;
      }
      measuredJobs++;
      jobs.push(job);
      if (job.usd == null) unpriced++;
      else cost += job.usd;
    }
    const tests = jobs.filter((j) => j.isTest);
    const shards = Map.groupBy(
      tests.filter((j) => shardName.test(j.name)),
      (j) => j.group,
    );
    const gaps = [...shards.values()]
      .filter((js) => js.length > 1)
      .map((js) => {
        const lengths = js.map((j) => j.seconds);
        return Math.max(...lengths) - Math.min(...lengths);
      });
    const run = {
      id: String(raw.id),
      date: raw.created_at,
      conclusion: raw.conclusion,
      wallSeconds,
      runnerSeconds: sum(jobs.map((j) => j.seconds)),
      testSeconds: sum(tests.map((j) => j.seconds)),
      shardGap: gaps.length ? Math.max(...gaps) : null,
      fallback: (typeof raw.fallback === 'string' && raw.fallback) || null,
    };
    runs.push(run);
    if (run.conclusion !== 'success') continue;
    for (const j of jobs) {
      if (!jobsByGroup.has(j.group))
        jobsByGroup.set(j.group, { name: j.group, jobs: 0, runnerSeconds: 0, steps: new Map() });
      const entry = jobsByGroup.get(j.group);
      entry.jobs++;
      entry.runnerSeconds += j.seconds;
      for (const step of j.steps) {
        const seconds = elapsed(step.started_at, step.completed_at);
        if (seconds) entry.steps.set(step.name, (entry.steps.get(step.name) || 0) + seconds);
      }
    }
  }
  if (excluded) warnings.push('Excluded ' + excluded + ' retried, incomplete or duplicate runs.');
  if (untimedCancellations)
    warnings.push('Omitted ' + untimedCancellations + ' cancelled jobs without steps or valid durations.');
  if (incomplete)
    warnings.push('Missing or invalid timing for ' + incomplete + ' jobs. Compute totals are partial.');
  if (unpriced && Object.keys(rates).length)
    warnings.push('No unique rate for ' + unpriced + ' jobs. Cost estimate withheld.');
  runs.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const green = runs.filter((r) => r.conclusion === 'success');
  const cancelled = runs.filter((r) => r.conclusion === 'cancelled');
  const unmapped = green.filter((r) => r.fallback);
  const other = green.filter((r) => !r.fallback);
  const testSeconds = sum(green.map((r) => r.testSeconds));
  const paths = [...Map.groupBy(unmapped, (r) => r.fallback)]
    .map(([path, rows]) => ({
      path,
      count: rows.length,
      testSeconds: sum(rows.map((r) => r.testSeconds)),
      id: rows.at(-1).id,
    }))
    .sort((a, b) => b.testSeconds - a.testSeconds);
  const fallback = {
    paths,
    count: unmapped.length,
    testSeconds: sum(paths.map((p) => p.testSeconds)),
    testShare: percent(sum(paths.map((p) => p.testSeconds)), testSeconds),
    medianSeconds: median(unmapped.map((r) => r.wallSeconds)),
    otherMedianSeconds: median(other.map((r) => r.wallSeconds)),
  };
  const groups = [...jobsByGroup.values()]
    .map(({ steps, ...g }) => ({
      ...g,
      share: percent(g.runnerSeconds, total(green)) || 0,
      topStep: [...steps].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    }))
    .sort((a, b) => b.runnerSeconds - a.runnerSeconds);
  const times = green.map((r) => r.wallSeconds).sort((a, b) => a - b);
  const stats = {
    count: runs.length,
    successes: green.length,
    cancelled: cancelled.length,
    failures: runs.filter((r) => r.conclusion === 'failure').length,
    medianSeconds: median(times),
    p90Seconds: times[Math.ceil(times.length * 0.9) - 1] ?? null,
    runnerSeconds: total(runs),
    greenRunnerSeconds: total(green),
    testSeconds,
    cancelledSeconds: total(cancelled),
    estimatedUsd:
      !unpriced && !incomplete && measuredJobs && Object.keys(rates).length
        ? Number(cost.toFixed(6))
        : null,
  };
  if (!green.length)
    warnings.push('No successful first attempts. No green-run duration or job ranking is available.');
  return {
    repo: history.repo,
    workflow: history.workflow,
    runs,
    stats,
    fallback,
    groups,
    findings: insights(runs, green, fallback, groups),
    warnings,
  };
}
