import { setTimeout as sleep } from 'node:timers/promises';
import { repository } from './runner-api.js';
import { chooseCloud } from './offers.js';

const pools = new Set(['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64']);
export function poolName(value) {
  if (!pools.has(value))
    throw new Error('Pool must be linux-x64, linux-arm64, darwin-x64 or darwin-arm64.');
  return value;
}
export function ticket({ repo, runId, attempt, pool, key = 'test' }) {
  repository(repo);
  poolName(pool);
  if (
    ![runId, attempt].every((n) => Number.isSafeInteger(n) && n > 0) ||
    typeof key !== 'string' ||
    !/^[a-z][a-z0-9-]{0,15}$/.test(key)
  )
    throw new Error('Invalid run number, attempt or job key.');
  const name = 'cci-' + runId + '-' + attempt + '-' + pool + '-' + key;
  if (name.length > 64) throw new Error('Runner name is too long.');
  return { name, jobName: 'Cheaper CI route [' + pool + '/' + key + ']' };
}

// Check both ends independently. The cloud selector never needs to know an admin-write token.
export function trusted({ repo, isPrivate, event, ref, defaultBranch, headRepo }) {
  if (isPrivate !== true || !defaultBranch || !repo || headRepo?.toLowerCase() !== repo.toLowerCase())
    return false;
  return (event === 'push' || event === 'workflow_dispatch') && ref === 'refs/heads/' + defaultBranch;
}

export async function route(input, { request, now = Date.now, wait = sleep } = {}) {
  const { repo, pool, waitSeconds = 20 } = input;
  const { name } = ticket(input);
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 90)
    throw new Error('Set waitSeconds between 0 and 90.');
  const hosted = chooseCloud(input.offers ?? [], {
    durationSeconds: input.durationSeconds,
    deadlineSeconds: input.deadlineSeconds,
    defaultLabel: input.defaultLabel,
    markupPercent: input.markupPercent,
  });
  const cloud = (reason) => ({
    ...hosted,
    runner: hosted.label,
    local: false,
    pricingReason: hosted.reason,
    reason,
  });
  if (!trusted(input)) return cloud('cloud-policy');
  if (!request) return cloud('no-read-token');
  const until = now() + waitSeconds * 1000;
  while (true) {
    const budget = until - now();
    if (budget <= 0) return cloud('no-ready-runner');
    let response;
    try {
      response = await request(
        'GET',
        '/repos/' + repo + '/actions/runners?name=' + name + '&per_page=100',
        undefined,
        Math.min(budget, 5000),
      );
    } catch {
      return cloud('lookup-unavailable');
    }
    if (now() >= until) return cloud('no-ready-runner');
    if (!Array.isArray(response?.runners)) return cloud('lookup-unavailable');
    const matches = response.runners.filter((r) => r?.name === name);
    if (matches.length > 1) return cloud('ambiguous-registration');
    const worker = matches[0];
    if (worker?.ephemeral === false) return cloud('persistent-runner');
    if (worker && worker.busy) return cloud('local-busy');
    if (worker?.status === 'online' && worker.busy === false) {
      const labels = (Array.isArray(worker.labels) ? worker.labels : [])
        .map((l) => l?.name)
        .filter(
          (l) =>
            typeof l === 'string' &&
            l.startsWith(name + '-') &&
            /^[a-f0-9]{16}$/.test(l.slice(name.length + 1)),
        );
      if (labels.length !== 1) return cloud('wrong-label');
      return {
        local: true,
        runner: labels[0],
        label: labels[0],
        provider: 'local',
        estimatedUsd: null,
        seconds: null,
        reason: 'local-ready',
        pool,
      };
    }
    const remaining = until - now();
    if (remaining <= 0) return cloud('no-ready-runner');
    await wait(Math.min(2500, remaining));
  }
}
