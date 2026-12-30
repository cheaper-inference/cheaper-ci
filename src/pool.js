import { privateDirectory } from './snapshot.js';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { repository } from './runner-api.js';
import { poolName } from './route.js';
import { createSlots, stateRoot, count } from './slots.js';
import { installRunner } from './runner-install.js';
import { executeRegisteredWorker } from './worker.js';
import { executeCloudWorker, requireModalCredentials } from './modal.js';

const configFields = new Set([
  'repo',
  'platform',
  'localSlots',
  'cloudSlots',
  'timeoutSeconds',
  'providersFile',
  'estimatedSeconds',
]);

async function readPoolFile(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o022 || info.size > 8192)
      throw new Error('Use a trusted pool file owned by this user without shared write permissions.');
    return JSON.parse(await file.readFile('utf8'));
  } finally {
    await file.close();
  }
}

export async function poolConfig(repo, path = process.env.CHEAPER_CI_POOL_CONFIG) {
  if (!path || !isAbsolute(path)) throw new Error('Set CHEAPER_CI_POOL_CONFIG to an absolute path.');
  const config = await readPoolFile(path);
  if (
    !config ||
    Object.keys(config).some((k) => !configFields.has(k)) ||
    repository(repo).toLowerCase() !== repository(config.repo).toLowerCase()
  )
    throw new Error('Invalid pool configuration or repository mismatch.');
  const platform = poolName(config.platform);
  const localSlots = count(config.localSlots ?? 1, 'Local slots');
  const cloudSlots = count(config.cloudSlots ?? 0, 'Cloud slots');
  const timeoutSeconds = count(config.timeoutSeconds ?? 1800, 'Timeout', 21600, 30);
  const { providersFile, estimatedSeconds = 300 } = config;
  if (!Number.isFinite(estimatedSeconds) || estimatedSeconds <= 0)
    throw new Error('estimatedSeconds must be a positive number.');
  if (!localSlots && !cloudSlots) throw new Error('Enable at least one slot.');
  if (localSlots && platform !== process.platform + '-' + process.arch)
    throw new Error('Pool platform differs from this machine.');
  if (cloudSlots && platform !== 'linux-x64') throw new Error('Remote capacity needs linux-x64.');
  let providers;
  if (providersFile !== undefined) {
    if (!cloudSlots || typeof providersFile !== 'string' || !isAbsolute(providersFile))
      throw new Error('providersFile requires cloud slots and an absolute path.');
    const { readProviders } = await import('./providers.js');
    providers = await readProviders(providersFile, { trusted: true });
  } else if (cloudSlots) {
    requireModalCredentials();
    import.meta.resolve('modal');
  }
  return { localSlots, cloudSlots, timeoutSeconds, auto: true, providers, estimatedSeconds };
}

async function dockerWorker(args) {
  const { executeDockerWorker } = await import('./docker.js');
  return executeDockerWorker(args);
}

// Revalidate persisted routing data. Never copy arbitrary operator fields to
// receipts, including the provider's connection details or the full decision.
function poolSelection({ provider, providerId, decisionReason, estimatedSeconds, estimatedUsd }) {
  if (
    !['docker', 'modal'].includes(provider) ||
    typeof providerId !== 'string' ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(providerId) ||
    providerId === 'local' ||
    !['lowest-cost', 'fastest'].includes(decisionReason) ||
    !Number.isFinite(estimatedSeconds) ||
    estimatedSeconds <= 0 ||
    !Number.isFinite(estimatedUsd) ||
    estimatedUsd < 0
  )
    return null;
  return { provider, providerId, decisionReason, estimatedSeconds, estimatedUsd };
}

export async function readPoolAssignment({ repo, state, name }) {
  if (!/^cci-[a-f0-9]{20}$/.test(name)) return null;
  const record = await readPoolFile(join(stateRoot(state), 'assignments', name + '.json'));
  if (typeof record?.repo !== 'string' || record.repo.toLowerCase() !== repo.toLowerCase()) return null;
  // Local and plain Modal assignments have no policy forecast.
  if (
    ['local', 'modal'].includes(record.provider) &&
    ['providerId', 'decisionReason', 'estimatedSeconds', 'estimatedUsd'].every(
      (key) => !Object.hasOwn(record, key),
    )
  )
    return { provider: record.provider };
  return poolSelection(record);
}

// Persist only the routing fields shown on a receipt. A lease may also carry
// SSH destinations and provider-specific configuration the receipt must omit.
function assignment(lease, policy) {
  if (lease.type === 'local' || (lease.type === 'modal' && !policy && !lease.decision))
    return { provider: lease.type };
  const { provider, decision, type } = lease;
  const selected = decision?.selected;
  const fields = poolSelection({
    provider: type,
    providerId: selected?.id,
    decisionReason: decision?.reason,
    estimatedSeconds: selected?.seconds,
    estimatedUsd: selected?.estimatedUsd,
  });
  if (
    !fields ||
    !policy ||
    !provider ||
    provider.id !== selected?.id ||
    provider.driver !== type ||
    selected.driver !== type ||
    (type === 'docker' && !provider.sshHost)
  )
    throw new Error('Invalid remote worker selection.');
  return fields;
}

export async function poolCommand(
  command,
  input,
  {
    signal,
    config = poolConfig,
    slots = createSlots,
    local = executeRegisteredWorker,
    install = installRunner,
    cloud = executeCloudWorker,
    docker = dockerWorker,
    state = stateRoot(),
  } = {},
) {
  const { repo, max, active } = input;
  const options = await config(repo);
  count(max, 'Maximum', 64, 1);
  count(active, 'Active', 64);
  const capacity = await slots({ ...options, state, signal, worker: true });
  if (command === 'pool-capacity') {
    const free = await capacity.inspect();
    const available = free.local + (free.remote ?? free.modal);
    return { available: Math.max(0, Math.min(max - active, available)) };
  }
  if (
    command !== 'pool-worker' ||
    typeof input.name !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(input.name) ||
    typeof input.jitConfig !== 'string' ||
    !/^[a-zA-Z0-9_+/-]+={0,2}$/.test(input.jitConfig)
  )
    throw new Error('Invalid scale set worker request.');
  const lease = await capacity.reserve();
  if (!lease) throw new Error('No worker capacity.');
  try {
    const selection = assignment(lease, options.providers);
    const records = await privateDirectory(join(state, 'assignments'));
    await writeFile(
      join(records, input.name + '.json'),
      JSON.stringify({ repo, ...selection, registeredAt: new Date().toISOString() }),
      { mode: 0o600, flag: 'wx' },
    );
    const args = { signal, jitConfig: input.jitConfig, timeoutSeconds: options.timeoutSeconds };
    if (lease.type === 'docker') return await docker({ ...args, sshHost: lease.provider.sshHost });
    if (lease.type === 'modal') return await cloud(args);
    const distribution = await install({ directory: join(state, 'cache'), signal });
    return await local({ ...args, directory: join(state, 'jobs'), distribution });
  } finally {
    await lease.release();
  }
}

export async function readPoolRequest(command) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (process.getuid() === 0) throw new Error();
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      text += chunk;
      if (text.length > 1024 * 1024) throw new Error();
    }
    const result = await poolCommand(command, JSON.parse(text), { signal: controller.signal });
    if (command === 'pool-capacity') console.log(JSON.stringify(result));
    else process.exitCode = result.code === 0 ? 0 : 1;
  } catch {
    throw new Error(
      'Scale set backend failed. Check operator configuration, host capacity and credentials.',
    );
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
