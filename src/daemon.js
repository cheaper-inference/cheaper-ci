import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { probeHost, sizeHost } from './host.js';
import { startWorker } from './worker.js';
import { poolName, ticket, trusted } from './route.js';
import { repository, workflowFile } from './runner-api.js';

// A job key corresponds to ONE downstream job. Each workflow attempt gets a fresh name.
// Only consider matching hosted router jobs that are actually running.
export function pendingTickets(run, jobs, { repo, pool, branch }) {
  if (
    !run ||
    run.status !== 'in_progress' ||
    run.repository?.private !== true ||
    run.repository.full_name?.toLowerCase() !== repo.toLowerCase() ||
    !Number.isSafeInteger(run.id) ||
    !Number.isSafeInteger(run.run_attempt) ||
    !trusted({
      repo,
      isPrivate: true,
      event: run.event,
      ref: 'refs/heads/' + run.head_branch,
      defaultBranch: branch,
      headRepo: run.head_repository?.full_name,
    })
  )
    return [];
  const requests = new Map();
  for (const job of jobs) {
    if (
      job.status !== 'in_progress' ||
      job.run_id !== run.id ||
      (job.run_attempt != null && job.run_attempt !== run.run_attempt)
    )
      continue;
    const match = /^Cheaper CI route \[([a-z0-9-]+)\/([a-z][a-z0-9-]{0,15})\]$/.exec(job.name);
    if (!match || match[1] !== pool) continue;
    const slot = ticket({ repo, runId: run.id, attempt: run.run_attempt, pool, key: match[2] });
    requests.set(
      slot.name,
      requests.has(slot.name) ? null : { ...slot, runId: run.id, attempt: run.run_attempt },
    );
  }
  return [...requests.values()].filter(Boolean);
}

export async function verifyRepo(request, repo) {
  const remote = await request('GET', '/repos/' + repository(repo));
  if (
    remote?.private !== true ||
    remote.full_name?.toLowerCase() !== repo.toLowerCase() ||
    !remote.default_branch
  )
    throw new Error('The runner requires a verified private repository with a default branch.');
  return remote.default_branch;
}

export function createDaemon({
  repo,
  workflow = 'cheaper-ci.yml',
  pool = process.platform + '-' + process.arch,
  request,
  distribution,
  directory,
  group = 1,
  sizing = {},
  log = () => {},
  start = startWorker,
  probe = probeHost,
  now = Date.now,
  paused = () => false,
}) {
  repository(repo);
  workflowFile(workflow);
  poolName(pool);
  const root = '/repos/' + repo + '/actions';
  const active = new Map(),
    attempted = new Map();
  let branch,
    refreshAt = 0,
    shuttingDown = false;
  async function retire(slot, reason) {
    if (slot.retiring) return slot.retiring;
    const finished = async () => {
      try {
        await slot.worker.cleanup();
        active.delete(slot.name);
        log({ event: 'retired', name: slot.name, reason });
      } catch {
        slot.retryAt = now() + 30000;
        log({ event: 'cleanup-error', name: slot.name, id: slot.worker.id });
      } finally {
        slot.retiring = null;
      }
    };
    slot.retiring = finished();
    return slot.retiring;
  }
  // Never time out an active job just because the hosted controller finished.
  // A runner that went unused (e.g. slow startup or busy fallback) must not linger forever.
  async function reap() {
    for (const slot of [...active.values()]) {
      if (slot.retiring || !slot.worker) continue;
      if (slot.retryAt) {
        if (now() >= slot.retryAt) await retire(slot, 'cleanup-retry');
        continue;
      }
      if (now() < slot.checkAt) continue;
      slot.checkAt = now() + 60000;
      let remote;
      try {
        remote = await request('GET', root + '/runners/' + slot.worker.id);
      } catch (error) {
        if (error.status === 404) await retire(slot, 'registration-gone');
        continue;
      }
      if (remote?.name === slot.name && remote.busy === false) await retire(slot, 'unused');
    }
    for (const [name, when] of attempted)
      if (now() - when > 3600000 && !active.has(name)) attempted.delete(name);
  }

  async function admit(candidate) {
    const { name } = candidate;
    if (active.has(name) || attempted.has(name)) return false;
    const slot = { name, worker: null };
    active.set(name, slot);
    attempted.set(name, now());
    try {
      const label = name + '-' + randomBytes(8).toString('hex');
      slot.worker = await start({ repo, name, label, distribution, directory, request, group });
      slot.checkAt = now() + 180000;
      log({ event: 'registered', name, id: slot.worker.id });
      slot.worker.done.then(
        ({ code }) => retire(slot, code === 0 ? 'runner-exited' : 'runner-failed'),
        () => retire(slot, 'runner-failed'),
      );
      return true;
    } catch (error) {
      active.delete(name);
      log({ event: 'registration-failed', name, message: error.message });
      return false;
    }
  }

  async function tick() {
    await reap();
    if (shuttingDown || paused()) return { reason: 'paused', available: 0, activeSlots: active.size };
    if (!branch || now() >= refreshAt) {
      branch = await verifyRepo(request, repo);
      refreshAt = now() + 60000;
    }
    const host = await probe({ directory });
    if (host.os + '-' + host.arch !== pool)
      throw new Error('Pool does not match host OS and architecture.');
    const capacity = sizeHost(host, { ...sizing, activeSlots: active.size });
    if (!capacity.available) return capacity;
    const current = await request(
      'GET',
      root + '/workflows/' + workflow + '/runs?status=in_progress&per_page=100',
    );
    if (!Array.isArray(current?.workflow_runs)) throw new Error('GitHub returned no workflow list.');
    const starts = [];
    // Bounding the scan keeps active repos within a predictable API budget.
    for (const run of current.workflow_runs.slice(0, 5)) {
      if (
        !Number.isSafeInteger(run.id) ||
        !Number.isSafeInteger(run.run_attempt) ||
        run.status !== 'in_progress'
      )
        continue;
      const data = await request(
        'GET',
        root + '/runs/' + run.id + '/attempts/' + run.run_attempt + '/jobs?per_page=100',
      );
      if (!Array.isArray(data?.jobs) || data.total_count > data.jobs.length) continue;
      for (const candidate of pendingTickets(run, data.jobs, { repo, pool, branch })) {
        if (
          active.has(candidate.name) ||
          attempted.has(candidate.name) ||
          starts.some((s) => s.name === candidate.name)
        )
          continue;
        if (shuttingDown || paused()) break;
        starts.push(candidate);
        if (starts.length >= capacity.available) break;
      }
      if (starts.length >= capacity.available) break;
    }
    const results = starts.length && !shuttingDown && !paused() ? await Promise.all(starts.map(admit)) : [];
    return { ...capacity, started: results.filter(Boolean).length };
  }

  async function shutdown() {
    shuttingDown = true;
    await Promise.all([...active.values()].filter((s) => s.worker).map((s) => retire(s, 'shutdown')));
    if (active.size)
      throw new Error(
        'Some runner registrations could not be removed. Check the private repository runner settings.',
      );
  }
  return { tick, shutdown, activeCount: () => active.size };
}

// Outbound polling only. No incoming port, remote shell or repository scripts run by the controller.
export async function supervise(daemon, { signal, log, intervalMs = 7000, wait = sleep }) {
  let delay = intervalMs,
    lastStatus;
  try {
    while (!signal.aborted) {
      try {
        const state = await daemon.tick();
        const status = {
          event: 'capacity',
          active: daemon.activeCount(),
          available: Math.max(0, state.available - (state.started ?? 0)),
          reason: state.reason,
        };
        if (JSON.stringify(status) !== lastStatus) log(status);
        lastStatus = JSON.stringify(status);
        delay = intervalMs;
      } catch (e) {
        delay = Math.max((e.retryAfter || 0) * 1000, Math.min(delay * 2, 60000));
        log({ event: 'poll-failed', status: e.status ?? null, retrySeconds: delay / 1000 });
      }
      try {
        await wait(delay, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  } finally {
    await daemon.shutdown();
  }
}
