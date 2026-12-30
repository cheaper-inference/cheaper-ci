// Count concurrent jobs in the original trace. A slot is free at its end time.
function peak(jobs) {
  const ends = jobs.map((job) => job.end).sort((a, b) => a - b);
  let finished = 0,
    maximum = 0;
  for (const [i, job] of jobs.entries()) {
    while (ends[finished] <= job.start) finished++;
    maximum = Math.max(maximum, i + 1 - finished);
  }
  return maximum;
}

export function simulateCapacity(history, { label, slots = 6, speed = 1 } = {}) {
  if (!Array.isArray(history?.runs)) throw new Error('Expected a history snapshot with a runs array.');
  if (typeof label !== 'string' || !label.trim() || /[\x00-\x1f\x7f]/.test(label)) {
    throw new Error('Specify one exact runner label.');
  }
  if (!Number.isInteger(slots) || slots < 1 || slots > 256)
    throw new Error('Slots must be an integer from 1 to 256.');
  if (!Number.isFinite(speed) || speed <= 0) throw new Error('Speed must be a positive finite multiplier.');

  const jobs = [],
    seen = new Set();
  let excluded = 0;
  for (const run of history.runs) {
    if (run?.run_attempt !== 1 || !Array.isArray(run.jobs)) continue;
    if (run.id != null) {
      if (seen.has(String(run.id))) continue;
      seen.add(String(run.id));
    }
    for (const job of run.jobs) {
      if (
        job?.conclusion !== 'success' ||
        !Array.isArray(job.labels) ||
        job.labels.length !== 1 ||
        job.labels[0] !== label
      )
        continue;
      const start = Date.parse(job.started_at),
        end = Date.parse(job.completed_at);
      if (!(end > start)) {
        excluded++;
        continue;
      }
      jobs.push({ start, end, ms: end - start });
    }
  }
  if (!jobs.length)
    throw new Error('No timed successful first-attempt jobs with that single runner label.');
  jobs.sort((a, b) => a.start - b.start);
  const total = jobs.reduce((sum, job) => sum + job.ms, 0);
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(Math.ceil(total / speed))) {
    throw new Error('Duration or speed exceeds the supported range.');
  }

  // Each job takes the first free local slot, or goes directly to the cloud.
  // Adding a slot never changes earlier slots, so their cumulative totals
  // represent all pool sizes in one pass through the observed start times.
  const pool = Array.from({ length: slots }, () => ({ last: null, count: 0, ms: 0 }));
  for (const job of jobs) {
    const free = pool.find(({ last }) => !last || (job.start - last.start) * speed >= last.ms);
    if (!free) continue;
    free.last = job;
    free.count++;
    free.ms += job.ms;
  }
  let localJobs = 0,
    offloaded = 0;
  const scenarios = pool.map((slot, i) => {
    localJobs += slot.count;
    offloaded += slot.ms;
    return {
      slots: i + 1,
      localJobs,
      cloudJobs: jobs.length - localJobs,
      localSeconds: Math.round(offloaded / speed) / 1000,
      offloadedSeconds: offloaded / 1000,
      cloudSeconds: (total - offloaded) / 1000,
    };
  });
  const notes = [
    'Only successful jobs on first attempts with this one exact label are included, even if another job failed.',
    'Observed starts stay fixed, with ties in snapshot order. Queues and dependency timing may hide actual demand.',
    'Identical always-available slots run at the assumed speed multiplier. Overflow goes straight to the cloud without waiting or retries.',
    'Offloaded seconds use original durations. Local seconds reflect the speed assumption. Neither predicts invoice savings or hardware compatibility.',
    ...(history.warnings ?? []),
  ];
  if (excluded)
    notes.push(
      `Excluded ${excluded} matching ${excluded === 1 ? 'job' : 'jobs'} without a positive duration.`,
    );
  return {
    repo: history.repo,
    workflow: history.workflow,
    label,
    speed,
    totalJobs: jobs.length,
    observedPeak: peak(jobs),
    observedSeconds: total / 1000,
    scenarios,
    notes,
  };
}
