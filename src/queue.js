import { setTimeout as delay } from 'node:timers/promises';
import { orderedReady } from './run-plan.js';

// A failed prerequisite blocks only its descendants. Jobs are never silently retried,
// including on a transport error where execution may already have started.
export async function runQueue({
  jobs,
  slots,
  execute,
  timings = {},
  maxCloudJobs = 0,
  localSlots = 1,
  waitSeconds = 30,
  signal,
  emit = () => {},
  clock = Date.now,
  sleep = delay,
}) {
  const statuses = Object.fromEntries(jobs.map((j) => [j.id, 'pending']));
  const records = new Map(),
    active = new Map();
  const started = clock();
  let cloudJobs = 0,
    waitingSince;
  function finish(job, status, fields = {}) {
    statuses[job.id] = status;
    const record = { id: job.id, status, ...fields };
    records.set(job.id, record);
    emit(record);
  }
  async function launch(job, lease) {
    const at = clock(),
      executor = lease.type;
    let outcome;
    const routing = lease.decision ? { routing: lease.decision } : {};
    try {
      emit({ id: job.id, status: 'running', executor, ...routing });
      outcome = await execute(job, executor, signal, lease.provider);
      if (!Number.isInteger(outcome?.code)) throw new Error('Missing exit code.');
    } catch (error) {
      outcome = {
        code: 1,
        error: error.publicMessage || 'Executor error. Check the job log and host configuration.',
      };
    } finally {
      try {
        await lease.release();
      } catch {
        outcome = { code: 1, error: 'Failed to release a slot. Check the state directory.' };
      }
    }
    const status = signal?.aborted ? 'cancelled' : outcome.code === 0 ? 'success' : 'failed';
    finish(job, status, {
      executor,
      offsetMs: at - started,
      elapsedMs: clock() - at,
      ...outcome,
      ...routing,
    });
    active.delete(job.id);
  }
  while (records.size < jobs.length) {
    let skipped;
    do {
      skipped = false;
      for (const job of jobs) {
        if (statuses[job.id] !== 'pending') continue;
        const failed = job.needs.find((id) => ['failed', 'cancelled', 'skipped'].includes(statuses[id]));
        if (signal?.aborted || failed) {
          finish(job, signal?.aborted ? 'cancelled' : 'skipped', failed ? { blockedBy: failed } : {});
          skipped = true;
        }
      }
    } while (skipped);
    if (records.size === jobs.length) break;
    const ready = orderedReady(jobs, statuses, timings);
    const finishedBefore = records.size;
    const rejected = new Map();
    for (const job of ready) {
      if (signal?.aborted) break;
      if (!localSlots && cloudJobs >= maxCloudJobs) {
        finish(job, 'failed', { code: 75, error: 'Cloud job limit reached.' });
        continue;
      }
      let lease;
      try {
        const prior = timings[job.id];
        lease = await slots.reserve({
          allowCloud: cloudJobs < maxCloudJobs,
          durationSeconds: Number.isFinite(prior) && prior > 0 ? prior : job.estimatedSeconds,
          onDecision: (decision) => rejected.set(job.id, decision),
        });
      } catch {
        finish(job, 'failed', { code: 1, error: 'Could not reserve a slot. Check state permissions.' });
        continue;
      }
      if (!lease) {
        // A short job can still fit a price or deadline limit that blocks
        // a longer job. Saturation alone can stop this admission pass.
        const routing = rejected.get(job.id);
        if (!routing) break;
        if (!localSlots && !routing.candidates.some((c) => ['busy', 'unreachable'].includes(c.excluded))) {
          finish(job, 'failed', {
            code: 75,
            error: 'No eligible provider. Check the routing decision.',
            routing,
          });
        }
        continue;
      }
      if (signal?.aborted) {
        await lease.release();
        break;
      }
      if (lease.type !== 'local') cloudJobs++;
      statuses[job.id] = 'running';
      active.set(job.id, launch(job, lease));
    }
    if (records.size !== finishedBefore) continue;
    if (active.size) {
      waitingSince = undefined;
      await Promise.race(active.values());
    } else if (records.size < jobs.length && !signal?.aborted) {
      if (!ready.length) continue;
      waitingSince ??= clock();
      const remaining = waitSeconds * 1000 - (clock() - waitingSince);
      if (remaining <= 0) {
        const info = await slots.inspect({ localOnly: true });
        const reason =
          info.reason ||
          (cloudJobs && cloudJobs >= maxCloudJobs
            ? 'cloud job limit reached'
            : 'all configured slots are in use');
        for (const job of ready)
          if (statuses[job.id] === 'pending')
            finish(job, 'failed', {
              code: 75,
              error: 'No available slot. ' + reason + '.',
              ...(rejected.has(job.id) ? { routing: rejected.get(job.id) } : {}),
            });
      } else
        await sleep(Math.min(500, remaining), undefined, { signal }).catch((e) => {
          if (!signal?.aborted) throw e;
        });
    }
  }
  const result = jobs.map((j) => records.get(j.id));
  return {
    status: signal?.aborted
      ? 'cancelled'
      : result.every((j) => j.status === 'success')
        ? 'success'
        : 'failed',
    elapsedMs: clock() - started,
    cloudJobs,
    jobs: result,
  };
}
