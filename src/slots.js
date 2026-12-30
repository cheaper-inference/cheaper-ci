import { lstat, writeFile, unlink, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { probeHost, sizeHost } from './host.js';

import { rankProviders, checkProvider } from './providers.js';
import { privateDirectory } from './snapshot.js';
export function stateRoot(state) {
  return resolve(state || join(homedir(), '.cheaper-ci'));
}
export function count(value, name, max = 32, min = 0) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(name + ' must be an integer from ' + min + ' to ' + max + '.');
  return value;
}

// One atomic file per slot. A remote job also takes a shared overflow slot,
// so configuring more hosts never multiplies the operator's concurrency limit.
async function lock(files) {
  for (const file of files) {
    const owner =
      JSON.stringify({ pid: process.pid, id: randomUUID(), at: new Date().toISOString() }) + '\n';
    try {
      await writeFile(file, owner, { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      throw e;
    }
    let released = false;
    return async () => {
      if (released) return;
      if ((await readFile(file, 'utf8')) !== owner)
        throw new Error('Slot ownership changed. Inspect ' + file);
      await unlink(file);
      released = true;
    };
  }
  return null;
}

async function exists(file) {
  try {
    await lstat(file);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}
async function free(files) {
  const used = await Promise.all(files.map(exists));
  return files.filter((_, i) => !used[i]);
}
function target(provider) {
  if (provider.driver !== 'docker') return provider.driver;
  return 'docker-' + createHash('sha256').update(provider.sshHost.toLowerCase()).digest('hex').slice(0, 24);
}

export async function createSlots({
  state,
  localSlots,
  cloudSlots = 0,
  auto = false,
  probe = probeHost,
  providers,
  estimatedSeconds = 300,
  worker = false,
  signal,
  check = checkProvider,
}) {
  count(localSlots, 'Local slots');
  count(cloudSlots, 'Cloud slots');
  const root = await privateDirectory(stateRoot(state));
  const dir = await privateDirectory(join(root, 'slots'));
  const paths = (type, amount) =>
    Array.from({ length: amount }, (_, i) => join(dir, type + '-' + (i + 1) + '.lock'));
  const local = paths('local', localSlots);
  const remote = paths('remote', cloudSlots);
  const paused = () => exists(join(root, 'PAUSE'));
  const entries = providers?.providers ?? [{ id: 'modal', driver: 'modal', slots: cloudSlots }];
  const targets = new Map(entries.map((p) => [p.id, paths(target(p), p.slots)]));
  const health = new Map();

  async function checkOnce(p) {
    let sample = health.get(p.id);
    if (!sample || sample.until <= Date.now()) {
      sample = {
        until: Date.now() + 10000,
        value: Promise.resolve()
          .then(() => check(p, { signal }))
          .catch(() => 'unreachable'),
      };
      health.set(p.id, sample);
    }
    return sample.value;
  }

  async function localCapacity() {
    const open = await free(local);
    if (!auto || !localSlots) return { open };
    const sizing = sizeHost(await probe({ directory: root }), {
      maxSlots: localSlots,
      activeSlots: local.length - open.length,
    });
    return { open: open.slice(0, sizing.available), reason: sizing.reason };
  }

  async function remoteCapacity(durationSeconds) {
    const open = await free(remote);
    const available = new Map(),
      unavailable = new Map();
    const rank = () => rankProviders(providers, { durationSeconds, worker, unavailable });
    const eligible = providers
      ? new Set(
          rank()
            .candidates.filter((c) => !c.excluded)
            .map((c) => c.id),
        )
      : null;
    await Promise.all(
      entries.map(async (p) => {
        if (eligible && !eligible.has(p.id)) return;
        const files = open.length ? await free(targets.get(p.id)) : [];
        if (!files.length) {
          unavailable.set(p.id, 'busy');
          return;
        }
        if (providers) {
          const reason = await checkOnce(p);
          if (reason) {
            unavailable.set(p.id, reason);
            return;
          }
        }
        available.set(p.id, files);
      }),
    );
    const total = [...available.values()].reduce((n, files) => n + files.length, 0);
    return { open, available, unavailable, rank, total: Math.min(total, open.length) };
  }

  async function inspect({ localOnly = false } = {}) {
    if (await paused()) return { local: 0, modal: 0, remote: 0, reason: 'paused' };
    const [host, other] = await Promise.all([
      localCapacity(),
      localOnly ? null : remoteCapacity(estimatedSeconds),
    ]);
    if (!other) return { local: host.open.length, reason: host.reason ?? null };
    const modalId = entries.find((p) => p.driver === 'modal')?.id;
    return {
      local: host.open.length,
      modal: Math.min(other.open.length, other.available.get(modalId)?.length ?? 0),
      remote: other.total,
      reason: host.reason ?? null,
    };
  }

  async function reserve({ allowCloud = true, durationSeconds = estimatedSeconds, onDecision } = {}) {
    if (signal?.aborted || (await paused())) return null;
    const host = await localCapacity();
    const releaseLocal = await lock(host.open);
    if (releaseLocal) return { type: 'local', release: releaseLocal };
    if (!allowCloud || !remote.length) return null;
    const pool = await remoteCapacity(durationSeconds);
    // A slow SSH probe or cold SDK import may outlast a short local job.
    // Recheck before paying for overflow.
    if (signal?.aborted || (await paused())) return null;
    if (providers && localSlots) {
      const retry = await lock((await localCapacity()).open);
      if (retry) return { type: 'local', release: retry };
    }
    let decision = providers ? pool.rank() : undefined;
    if (decision && !decision.selected) {
      onDecision?.(decision);
      return null;
    }
    if (!pool.total) return null;
    const releaseRemote = await lock(pool.open);
    if (!releaseRemote) return null;
    let releaseTarget;
    try {
      // Another process may have taken our first choice since the probe.
      // Re-rank before launching anything. Never replay a dispatched job.
      while (!providers || decision.selected) {
        const p = providers ? entries.find((entry) => entry.id === decision.selected.id) : entries[0];
        releaseTarget = await lock(pool.available.get(p.id));
        if (releaseTarget) {
          return {
            type: p.driver,
            provider: providers ? p : undefined,
            decision,
            async release() {
              try {
                await releaseTarget();
              } finally {
                await releaseRemote();
              }
            },
          };
        }
        if (!providers) break;
        pool.unavailable.set(p.id, 'busy');
        decision = pool.rank();
      }
      if (decision) onDecision?.(decision);
      return null;
    } finally {
      if (!releaseTarget) await releaseRemote();
    }
  }
  return { inspect, reserve };
}
