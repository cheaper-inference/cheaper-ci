import { readPoolAssignment } from './pool.js';
import { chooseCloud } from './offers.js';
import { ticket } from './route.js';

// A matching record on page one is insufficient. A second job with the same
// display name on another page makes attribution ambiguous.
async function matchingJobs(request, endpoint, name) {
  const matches = [];
  let seen = 0,
    total;
  for (let page = 1; page <= 100; page++) {
    const data = await request('GET', endpoint + '?per_page=100&page=' + page);
    if (!Array.isArray(data?.jobs)) return null;
    if (data.total_count !== undefined) {
      if (
        !Number.isSafeInteger(data.total_count) ||
        data.total_count < 0 ||
        (total !== undefined && data.total_count !== total)
      )
        return null;
      total = data.total_count;
    }
    matches.push(...data.jobs.filter((job) => job?.name === name));
    seen += data.jobs.length;
    if (total === undefined ? data.jobs.length < 100 : seen === total) return matches;
    if (!data.jobs.length || seen > total) return null;
  }
  return null;
}

const positiveId = (value) => Number.isSafeInteger(value) && value > 0;

const hosted =
  /^(?:ubuntu-(?:latest|\d{2}\.\d{2})(?:-arm)?|windows-(?:latest|\d{4})|macos-(?:latest|\d+)(?:-intel)?)$/;

export async function receipt({
  repo,
  runId,
  attempt = 1,
  pool = 'linux-x64',
  key = 'test',
  jobName = 'Test',
  offers = [],
  markupPercent = 0,
  request,
  state,
}) {
  const slot = ticket({ repo, runId, attempt, pool, key });
  if (
    typeof jobName !== 'string' ||
    !jobName.trim() ||
    /[\x00-\x1f\x7f]/.test(jobName) ||
    jobName === slot.jobName
  ) {
    throw new Error('Supply the exact downstream job name, separate from the routing job.');
  }
  chooseCloud(offers, { markupPercent });
  const result = {
    repo,
    runId,
    attempt,
    jobName,
    jobId: null,
    conclusion: null,
    route: 'unknown',
    verified: false,
    label: null,
    seconds: null,
    provider: null,
    billedSeconds: null,
    baseUsd: null,
    markupUsd: null,
    estimatedUsd: null,
    notes: [
      'Verification covers the assignment reported by GitHub. Runner labels alone cannot establish provider ownership.',
      'Estimates use observed job time and configured rates. They exclude the routing job, credits and taxes. Check provider invoices for actual charges.',
    ],
  };
  const unknown = (reason) => ({ ...result, reason });
  const endpoint = `/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs`;
  let jobs;
  try {
    jobs = await matchingJobs(request, endpoint, jobName);
  } catch {
    return unknown('lookup-unavailable');
  }
  if (!jobs) return unknown('incomplete-response');
  if (jobs.length !== 1) return unknown(jobs.length ? 'duplicate-job' : 'job-not-found');

  const [job] = jobs;
  if (
    !positiveId(job.id) ||
    job.run_id !== runId ||
    (job.run_attempt != null && job.run_attempt !== attempt)
  ) {
    return unknown('wrong-run-or-attempt');
  }
  result.jobId = job.id;
  if (
    job.status !== 'completed' ||
    !['success', 'failure', 'timed_out', 'cancelled'].includes(job.conclusion)
  ) {
    return unknown('no-completed-execution');
  }
  result.conclusion = job.conclusion;
  const ms = Date.parse(job.completed_at) - Date.parse(job.started_at);
  if (!(ms > 0)) return unknown('missing-timing');
  result.seconds = ms / 1000;
  if (!positiveId(job.runner_id) || typeof job.runner_name !== 'string' || !job.runner_name.trim()) {
    return unknown('missing-assignment');
  }
  if (!Array.isArray(job.labels) || job.labels.length !== 1 || typeof job.labels[0] !== 'string') {
    return unknown('ambiguous-label');
  }

  const [label] = job.labels;
  if (label === 'cheaper-ci') {
    let selection;
    try {
      selection = await readPoolAssignment({ repo, state, name: job.runner_name });
    } catch {
      return unknown('pool-record-unavailable');
    }
    if (!selection) return unknown('pool-assignment-mismatch');
    if (selection.providerId) {
      result.notes[1] =
        'Estimated time and cost come from the provider decision before launch. Seconds reflect GitHub job time. Check provider invoices for actual charges.';
    }
    return {
      ...result,
      label,
      route: selection.provider === 'local' ? 'local' : 'cloud',
      ...selection,
      verified: true,
      reason: 'matched-pool-record',
    };
  }
  if (/^cci-/i.test(label) || /^cci-/i.test(job.runner_name)) {
    if (
      job.runner_name !== slot.name ||
      !label.startsWith(slot.name + '-') ||
      !/^[a-f0-9]{16}$/.test(label.slice(slot.name.length + 1))
    ) {
      return unknown('local-assignment-mismatch');
    }
    return {
      ...result,
      route: 'local',
      verified: true,
      label,
      provider: 'local',
      reason: 'matched-ticket',
    };
  }

  const offer = offers.find((item) => item.label === label);
  if (!offer && !hosted.test(label)) return unknown('unrecognized-label');
  const cloud = { ...result, route: 'cloud', verified: true, label };
  if (!offer) return { ...cloud, reason: 'no-matching-rate' };

  // Price only the observed assignment. Forecast speed, availability and queue
  // estimates affect routing decisions but cannot change an observed runtime.
  const { provider, billedSeconds, baseUsd, markupUsd, estimatedUsd } = chooseCloud(
    [{ ...offer, speed: 1, queueSeconds: 0, available: true }],
    { durationSeconds: result.seconds, markupPercent },
  );
  return { ...cloud, provider, billedSeconds, baseUsd, markupUsd, estimatedUsd, reason: 'matched-rate' };
}
