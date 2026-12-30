import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, writeFile, rename, mkdtemp, realpath, rm } from 'node:fs/promises';
import { writeSync } from 'node:fs';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { createSnapshot, privateDirectory, excluded } from './snapshot.js';
import { executeLocal } from './local-executor.js';
import { executeCloud, requireModalCredentials } from './modal.js';
import { readProviders, rankProviders } from './providers.js';
import { loadPlan, orderedReady } from './run-plan.js';
import { runQueue } from './queue.js';
import { createSlots, count, stateRoot } from './slots.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const option = (value, fallback) => (value === undefined ? fallback : Number(value));
const clean = (text) => String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
const logLimit = 4 * 1024 * 1024;
function validate(o) {
  if (o.cloud !== undefined && !['modal', 'auto'].includes(o.cloud))
    throw new Error('Use --cloud modal or --cloud auto.');
  if ((o.cloud === 'auto') !== !!o.providers)
    throw new Error('Use --cloud auto together with --providers FILE.');
  if (!o.cloud && (o['cloud-slots'] !== undefined || o['max-cloud-jobs'] !== undefined))
    throw new Error('Cloud limits require explicit --cloud modal or --cloud auto.');
  const localSlots = count(option(o.slots, 1), 'Local slots');
  const cloudSlots = count(option(o['cloud-slots'], o.cloud ? 1 : 0), 'Cloud slots', 32, o.cloud ? 1 : 0);
  const maxCloudJobs = count(
    option(o['max-cloud-jobs'], cloudSlots),
    'Maximum cloud jobs',
    256,
    o.cloud ? 1 : 0,
  );
  const waitSeconds = count(option(o.wait, 30), 'Queue wait', 3600);
  if (!localSlots && !cloudSlots) throw new Error('Enable at least one local or cloud slot.');
  for (const path of o['cache-path'] ?? []) {
    if (
      path
        .split('/')
        .some((part) => !/^[a-zA-Z0-9_.-]+$/.test(part) || ['.', '..'].includes(part) || excluded(part))
    )
      throw new Error('Use a safe project-relative build cache directory.');
  }
  return { localSlots, cloudSlots, maxCloudJobs, waitSeconds };
}
async function loadTimings(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}
export async function runProject(
  o = {},
  command,
  {
    signal,
    log = (message) => process.stderr.write(message),
    local = executeLocal,
    cloud = executeCloud,
    docker = async (args) => (await import('./docker.js')).executeDocker(args),
    e2b = async (args) => (await import('./e2b.js')).executeE2B(args),
    check,
    slots = createSlots,
  } = {},
) {
  const root = await realpath(o.root || process.cwd());
  const options = validate(o);
  const providers = o.providers
    ? await readProviders(o.providers, { trusted: !o['dry-run'], root })
    : undefined;
  const planOptions = { root, file: o.file, command, full: o.full };
  if (o.file && command) throw new Error('Choose a plan file or an explicit command.');
  const plan = await loadPlan(planOptions);
  const state = stateRoot(o.state);
  if (
    state === root ||
    (state.startsWith(root + sep) &&
      !state.startsWith(join(root, '.cheaper-ci') + sep) &&
      state !== join(root, '.cheaper-ci'))
  )
    throw new Error('Keep state outside the project or under .cheaper-ci.');
  const project = join(state, 'projects', hash(root).slice(0, 24));
  const scheduleId = hash(
    JSON.stringify(plan.jobs.map((j) => [j.id, j.needs, j.steps, j.env])) +
      process.platform +
      process.arch +
      process.versions.node.split('.')[0],
  );
  const history = join(project, 'timings-' + scheduleId + '.json');
  const timings = await loadTimings(history);
  for (const id of Object.keys(timings))
    if (!Number.isFinite(timings[id]) || timings[id] <= 0) delete timings[id];
  const jobs = plan.jobs;
  const selection = Object.fromEntries(
    jobs
      .filter((j) => j.selection)
      .map((j) => [
        j.id,
        { mode: j.selection.mode, reasons: j.selection.reasons, files: j.selection.files?.length },
      ]),
  );
  const settings = { plan: plan.source, ...options, automaticCapacity: !!o.auto, selection };
  if (o['dry-run'])
    return {
      ...settings,
      status: 'planned',
      ready: orderedReady(jobs, {}, timings).map((j) => j.id),
      jobs: jobs.map((j) => ({
        id: j.id,
        needs: j.needs,
        steps: j.steps.length,
        timeoutSeconds: j.timeoutSeconds,
        estimatedSeconds: timings[j.id] || j.estimatedSeconds,
        ...(providers
          ? {
              overflowPreview: rankProviders(providers, {
                durationSeconds: timings[j.id] || j.estimatedSeconds,
              }),
            }
          : {}),
      })),
    };
  if (o.cloud === 'modal') requireModalCredentials();
  await privateDirectory(state);
  await privateDirectory(project);
  const runs = await privateDirectory(join(project, 'runs'));
  const runId = randomUUID();
  const directory = await privateDirectory(join(runs, runId));
  // Never nest a job under the checkout, where npm or Git could discover a
  // parent project and run the wrong scripts. Keep only receipts in state.
  const work = await mkdtemp(join(tmpdir(), 'cheaper-ci-work-'));
  const start = Date.now();
  try {
    const snapshot = await createSnapshot({ root, directory: work });
    if (jobs.some((j) => j.selection?.mode === 'subset')) {
      const latest = await loadPlan(planOptions);
      if (JSON.stringify(latest) !== JSON.stringify(plan))
        throw new Error('Selection changed during snapshot. Retry with --full.');
    }
    if (!o.json) log('Run ' + runId + ' · ' + snapshot.files + ' files · ' + jobs.length + ' jobs\n');
    const capacity = await slots({ state, ...options, auto: !!o.auto, signal, providers, check });
    const result = await runQueue({
      jobs,
      slots: capacity,
      timings,
      ...options,
      signal,
      emit(record) {
        if (!o.json)
          log(
            '[' +
              record.id +
              '] ' +
              record.status +
              (record.executor ? ' · ' + record.executor : '') +
              (record.status === 'running' && record.routing?.selected
                ? ' · ' +
                  record.routing.selected.id +
                  ' · est. $' +
                  Number(record.routing.selected.estimatedUsd.toPrecision(6)) +
                  ' · ' +
                  record.routing.reason
                : '') +
              (record.elapsedMs != null ? ' · ' + record.elapsedMs + ' ms' : '') +
              (record.error ? ' · ' + record.error : '') +
              '\n',
          );
      },
      async execute(job, executor, signal, provider) {
        const file = await open(join(directory, job.id + '.log'), 'wx', 0o600);
        let bytes = 0,
          truncated = false;
        try {
          const onLog = (stream, chunk) => {
            if (bytes >= logLimit) {
              truncated = true;
              return;
            }
            const data = Buffer.from(chunk);
            const part = data.subarray(0, logLimit - bytes);
            writeSync(file.fd, part);
            bytes += part.length;
            if (part.length < data.length) truncated = true;
            if (!o.json) log('[' + job.id + '] ' + clean(part.toString()));
          };
          const args = { snapshot, directory: work, job, signal, onLog };
          let outcome;
          if (executor === 'modal') outcome = await cloud(args);
          else if (executor === 'e2b') outcome = await e2b({ ...args, template: provider.template });
          else if (executor === 'docker') outcome = await docker({ ...args, sshHost: provider.sshHost });
          else if (executor === 'local')
            outcome = await local({
              ...args,
              cacheDirectory: o.cache ? join(project, 'npm') : undefined,
              buildCacheDirectory: join(project, 'build', scheduleId, job.id),
              buildCachePaths: o['cache-path'] ?? [],
            });
          else throw new Error('Unknown executor.');
          return { ...outcome, log: job.id + '.log', truncated };
        } finally {
          await file.close();
        }
      },
    });
    const receipt = {
      runId,
      ...settings,
      startedAt: new Date(start).toISOString(),
      snapshot: snapshot.digest,
      files: snapshot.files,
      directory,
      ...result,
      ...(providers
        ? {
            estimatedRemoteUsd: result.jobs.reduce(
              (sum, j) => sum + (j.routing?.selected?.estimatedUsd ?? 0),
              0,
            ),
          }
        : {}),
      totalMs: Date.now() - start,
    };
    await writeFile(join(directory, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    const next = {};
    for (const job of result.jobs) {
      if (job.status === 'success' && job.elapsedMs > 0 && job.executor === 'local')
        next[job.id] = job.elapsedMs / 1000;
      else if (Number.isFinite(timings[job.id]) && timings[job.id] > 0) next[job.id] = timings[job.id];
    }
    const temp = join(directory, 'timings.json');
    await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    await rename(temp, history);
    return receipt;
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function runCLI(o, command) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const result = await runProject(o, command, { signal: abort.signal });
    if (o.json || o['dry-run']) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(
        'Cheaper CI · ' +
          result.status +
          ' · ' +
          result.totalMs +
          ' ms · ' +
          result.cloudJobs +
          ' cloud jobs',
      );
      console.log('Receipt and logs in ' + result.directory);
    }
    if (result.status === 'cancelled') process.exitCode = 130;
    if (result.status === 'failed') {
      const failure = result.jobs.find((j) => j.status === 'failed');
      process.exitCode = failure?.code > 0 && failure.code < 256 ? failure.code : 1;
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
