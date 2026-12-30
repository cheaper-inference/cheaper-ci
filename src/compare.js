import { analyze } from './audit.js';

const round = (value) => Number(value.toFixed(2));
const decrease = (a, b) => (a == null || b == null ? null : round(a - b));

// analyze() keeps partially timed jobs visible for diagnosis. A missing job
// duration in just one window must not turn into apparent compute savings.
function measured(jobs) {
  const active = jobs.filter(
    (job) => job.conclusion !== 'skipped' && !(job.conclusion === 'neutral' && !job.started_at),
  );
  return (
    active.length > 0 && active.every((job) => Date.parse(job.completed_at) >= Date.parse(job.started_at))
  );
}

function summarize(history, label, notes) {
  const { repo, workflow, runs, stats, warnings } = analyze(history);
  if (!runs.length) throw new Error(label + ' snapshot has no eligible first attempts.');
  notes.push(...warnings.map((warning) => label + ' — ' + warning));
  const green = new Set(runs.filter((run) => run.conclusion === 'success').map((run) => run.id));
  const missing = history.runs.some(
    (run) => green.has(String(run.id)) && (!Array.isArray(run.jobs) || !measured(run.jobs)),
  );
  if (missing) notes.push(label + ' has incomplete green job timings. Mean compute is unavailable.');
  const end = Math.max(...runs.map((run) => Date.parse(run.date) + run.wallSeconds * 1000));
  const { count, successes, failures, cancelled, medianSeconds, p90Seconds } = stats;
  return {
    repo,
    workflow,
    firstCreatedAt: new Date(runs[0].date).toISOString(),
    lastCompletedAt: new Date(end).toISOString(),
    count,
    successes,
    failures,
    cancelled,
    medianSeconds,
    p90Seconds,
    meanGreenRunnerSeconds: !successes || missing ? null : round(stats.greenRunnerSeconds / successes),
    failureRatePct: round((100 * failures) / count),
    cancelRatePct: round((100 * cancelled) / count),
  };
}

export function compareHistory(baseline, followup) {
  if (
    typeof baseline?.repo !== 'string' ||
    !baseline.repo.trim() ||
    typeof followup?.repo !== 'string' ||
    baseline.repo.toLowerCase() !== followup.repo.toLowerCase() ||
    typeof baseline.workflow !== 'string' ||
    !baseline.workflow.trim() ||
    baseline.workflow !== followup.workflow
  ) {
    throw new Error('Snapshots must identify the same repository and workflow file.');
  }
  const notes = [
    'Deltas are before minus after. Positive values mean less time or a lower rate. Rate differences are percentage points.',
    'Times cover successful first attempts. Failure and cancellation rates use all eligible first attempts and count only failure and cancelled conclusions respectively.',
    'Workload mix, runner capacity and cache state may differ. These observations do not establish causation or invoice savings.',
  ];
  const before = summarize(baseline, 'Before', notes);
  const after = summarize(followup, 'After', notes);
  const ids = new Set(baseline.runs.map((run) => String(run.id)));
  if (followup.runs.some((run) => ids.has(String(run.id)))) {
    throw new Error('Snapshots overlap in run IDs. Collect a fresh, disjoint sample.');
  }
  if (Date.parse(before.lastCompletedAt) > Date.parse(after.firstCreatedAt)) {
    throw new Error(
      'Run windows overlap or are reversed. The before runs must finish before the after runs start.',
    );
  }
  if ([before, after].some((sample) => sample.successes > 0 && sample.successes < 10)) {
    notes.push(
      'With fewer than ten successful runs, the nearest-rank p90 is the slowest observed success.',
    );
  }
  const delta = {
    medianSeconds: decrease(before.medianSeconds, after.medianSeconds),
    p90Seconds: decrease(before.p90Seconds, after.p90Seconds),
    meanGreenRunnerSeconds: decrease(before.meanGreenRunnerSeconds, after.meanGreenRunnerSeconds),
    failureRatePoints: decrease(before.failureRatePct, after.failureRatePct),
    cancelRatePoints: decrease(before.cancelRatePct, after.cancelRatePct),
  };
  return { before, after, delta, notes };
}
