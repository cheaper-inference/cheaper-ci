import { homedir } from 'node:os';
import { mkdir, lstat, writeFile, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { installRunner, RUNNER_VERSION } from './runner-install.js';
import { githubRequest, repository, workflowFile } from './runner-api.js';
import { createDaemon, supervise, verifyRepo } from './daemon.js';
import { probeHost, sizeHost } from './host.js';
import { poolName } from './route.js';

export const hostPool = process.platform + '-' + process.arch;
const num = (value) => (value === undefined ? undefined : Number(value));
async function privateRoot(root) {
  await mkdir(root, { mode: 0o700, recursive: true });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error('Select a private state directory owned by this user (mode 0700).');
}
async function canListRunners(request, repo) {
  const data = await request('GET', '/repos/' + repo + '/actions/runners?per_page=1');
  if (!Array.isArray(data?.runners)) throw new Error('Invalid runner list response.');
}

async function preflight(repo, workflow, token) {
  repository(repo);
  workflowFile(workflow);
  if (!token) throw new Error('Set CHEAPER_CI_TOKEN or GH_TOKEN to check repository access.');
  const request = githubRequest(token);
  const checks = [];
  async function check(name, probe, hint) {
    try {
      await probe();
      checks.push({ name, pass: true });
    } catch (error) {
      checks.push({ name, pass: false, httpStatus: error.status ?? null, hint });
    }
  }
  await check(
    'private-repository',
    () => verifyRepo(request, repo),
    'Confirm the token can read this private repository and its default branch.',
  );
  if (checks[0].pass) {
    await check(
      'active-workflow',
      async () => {
        const data = await request('GET', '/repos/' + repo + '/actions/workflows/' + workflow);
        if (data?.path !== '.github/workflows/' + workflow || data.state !== 'active') throw new Error();
      },
      'Check Actions read access and enable the workflow on the default branch.',
    );
    await check(
      'runner-list',
      () => canListRunners(request, repo),
      'Check repository Administration read access and self-hosted runner policy.',
    );
  }
  return {
    repo,
    workflow,
    checks,
    readChecksPassed: checks.every((c) => c.pass),
    notes: [
      'Read checks only. Registration needs Administration write. The workflow secret and cloud capacity are untested.',
    ],
  };
}

export async function runHost(o) {
  const pool = poolName(hostPool);
  const directory = resolve(o.state || join(homedir(), '.cheaper-ci'));
  const sizing = {
    maxSlots: num(o.slots),
    idleSeconds: num(o.idle),
    cpuPerSlot: num(o.cpus),
    memoryMbPerSlot: num(o.memory),
    diskMbPerSlot: num(o.disk),
  };
  const snapshot = await probeHost({ directory: existsSync(directory) ? directory : homedir() });
  const capacity = sizeHost(snapshot, sizing);
  const action = [o.install, o.pause, o.resume, o.start, o.check].filter(Boolean).length;
  if (action > 1) throw new Error('Choose just one of --check, --start, --install, --pause or --resume.');
  const pause = join(directory, 'PAUSE');
  if (!action)
    return {
      pool,
      directory,
      version: RUNNER_VERSION,
      paused: existsSync(pause),
      host: snapshot,
      capacity,
    };
  if (o.check)
    return {
      pool,
      capacity,
      paused: existsSync(pause),
      ...(await preflight(
        o.repo,
        o.workflow || 'cheaper-ci.yml',
        process.env.CHEAPER_CI_TOKEN || process.env.GH_TOKEN,
      )),
    };
  if (o.start && (!o['trust-private'] || process.getuid() === 0))
    throw new Error(
      'Use a non-root, dedicated machine and --trust-private only for a fully trusted private repository.',
    );
  if (o.start) {
    repository(o.repo);
    workflowFile(o.workflow || 'cheaper-ci.yml');
    if (!process.env.CHEAPER_CI_TOKEN)
      throw new Error('Set CHEAPER_CI_TOKEN on the host for this one private repository.');
  }
  await privateRoot(directory);
  if (o.pause) {
    try {
      await writeFile(pause, 'Paused by operator\n', { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    return { paused: true, directory };
  }
  if (o.resume) {
    const info = await lstat(pause).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (info && !info.isFile()) throw new Error('Unexpected pause marker.');
    if (info) await unlink(pause);
    return { paused: false, directory };
  }
  const install = () => installRunner({ directory: join(directory, 'cache') });
  if (o.install) return { distribution: await install(), version: RUNNER_VERSION };
  const group = num(o.group) ?? 1;
  if (!Number.isSafeInteger(group) || group < 1)
    throw new Error('Expected a positive integer runner group.');
  const request = githubRequest(process.env.CHEAPER_CI_TOKEN);
  // Do not propagate the administration token to any subprocess.
  delete process.env.CHEAPER_CI_TOKEN;
  const repo = o.repo,
    workflow = o.workflow || 'cheaper-ci.yml';
  await verifyRepo(request, repo);
  const remote = await request('GET', '/repos/' + repo + '/actions/workflows/' + workflow);
  if (remote?.state !== 'active' || remote.path !== '.github/workflows/' + workflow)
    throw new Error('Expected the named workflow to be enabled on the default branch.');
  try {
    await canListRunners(request, repo);
  } catch {
    throw new Error(
      'Cannot list repository runners. Check Administration permissions and self-hosted runner policy.',
    );
  }
  const distribution = await install();
  const work = join(directory, 'jobs');
  await privateRoot(work);
  const lock = join(directory, 'running.pid');
  try {
    await writeFile(lock, String(process.pid) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code === 'EEXIST')
      throw new Error('Runner state already locked. Check ' + lock + ' before restarting.');
    throw e;
  }
  const log = (entry) => console.error(JSON.stringify({ at: new Date().toISOString(), ...entry }));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const daemon = createDaemon({
      repo,
      pool,
      workflow,
      request,
      group,
      sizing,
      directory: work,
      distribution,
      log,
      paused: () => existsSync(pause),
    });
    log({ event: 'watching', repo, workflow, pool, version: RUNNER_VERSION });
    await supervise(daemon, { signal: controller.signal, log });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await unlink(lock);
  }
  return { stopped: true };
}
