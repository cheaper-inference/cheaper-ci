import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimateOffer } from './offers.js';

function fields(value, allowed, name) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new Error('Unexpected fields or invalid ' + name + '.');
}
function numeric(value, name, positive = false) {
  if (!Number.isFinite(value) || (positive ? value <= 0 : value < 0))
    throw new Error('Invalid ' + name + '.');
  return value;
}
function limits({ policy = 'cheapest', deadlineSeconds, maxEstimatedUsd }) {
  if (!['cheapest', 'fastest'].includes(policy)) throw new Error('Use cheapest or fastest routing.');
  if (deadlineSeconds !== undefined) numeric(deadlineSeconds, 'deadlineSeconds', true);
  if (maxEstimatedUsd !== undefined) numeric(maxEstimatedUsd, 'maxEstimatedUsd');
  return { policy, deadlineSeconds, maxEstimatedUsd };
}

export async function parseProviders(input) {
  fields(
    input,
    ['version', 'providers', 'policy', 'deadlineSeconds', 'maxEstimatedUsd'],
    'provider configuration',
  );
  if (
    input.version !== 1 ||
    !Array.isArray(input.providers) ||
    !input.providers.length ||
    input.providers.length > 16
  )
    throw new Error('Expected version 1 with 1 to 16 providers.');
  const ids = new Set(),
    targets = new Set(),
    providers = [];
  for (const source of input.providers) {
    const extra = source?.driver === 'docker' ? ['sshHost'] : source?.driver === 'e2b' ? ['template'] : [];
    fields(
      source,
      [
        'id',
        'driver',
        'slots',
        'available',
        'perMinute',
        'queueSeconds',
        'startupSeconds',
        'speed',
        'roundSeconds',
        ...extra,
      ],
      'provider',
    );
    const {
      id,
      driver,
      slots = 1,
      available = true,
      perMinute,
      queueSeconds = 0,
      startupSeconds = 0,
      speed = 1,
      roundSeconds = 1,
    } = source;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || ids.has(id) || id === 'local')
      throw new Error('Expected unique lowercase provider ids.');
    ids.add(id);
    if (!['modal', 'e2b', 'docker'].includes(driver)) throw new Error('Unknown provider driver.');
    if (!Number.isSafeInteger(slots) || slots < 1 || slots > 32 || typeof available !== 'boolean')
      throw new Error('Expected 1 to 32 slots and boolean availability.');
    if (!Number.isSafeInteger(roundSeconds) || roundSeconds < 1) throw new Error('Invalid roundSeconds.');
    numeric(perMinute, 'perMinute');
    numeric(speed, 'speed', true);
    numeric(queueSeconds, 'queueSeconds');
    numeric(startupSeconds, 'startupSeconds');
    const p = {
      id,
      driver,
      slots,
      available,
      perMinute,
      queueSeconds,
      startupSeconds,
      speed,
      roundSeconds,
    };
    if (driver === 'docker') p.sshHost = (await import('./docker.js')).validateSshHost(source.sshHost);
    if (driver === 'e2b') p.template = (await import('./e2b.js')).validateTemplate(source.template);
    const target = driver === 'docker' ? driver + '-' + p.sshHost.toLowerCase() : driver;
    if (targets.has(target)) throw new Error('Duplicate provider target. Set slots on a single entry.');
    targets.add(target);
    providers.push(p);
  }
  return { ...limits(input), providers };
}

export async function readProviders(file, { trusted = false, root } = {}) {
  if (!file || typeof file !== 'string') throw new Error('Specify --providers FILE.');
  const path = await realpath(file);
  if (trusted && root && (path === root || path.startsWith(root + sep)))
    throw new Error('Keep the live provider configuration outside the project checkout.');
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let data;
  try {
    const stat = await fh.stat();
    if (
      !stat.isFile() ||
      stat.size > 65536 ||
      (trusted && (stat.uid !== process.getuid() || stat.mode & 0o022))
    )
      throw new Error(
        'Use a regular provider file up to 64 KiB, owned by you without shared write access.',
      );
    try {
      data = JSON.parse(await fh.readFile('utf8'));
    } catch {
      throw new Error('Invalid provider JSON.');
    }
  } finally {
    await fh.close();
  }
  return parseProviders(data);
}

// The decision is safe for receipts. Provider addresses, templates and credentials stay in the controller.
export function rankProviders(
  config,
  { durationSeconds = 300, worker = false, unavailable = new Map(), ...options } = {},
) {
  numeric(durationSeconds, 'durationSeconds', true);
  const { policy, deadlineSeconds, maxEstimatedUsd } = limits({ ...config, ...options });
  const candidates = config.providers.map((p) => {
    const { seconds, billedSeconds, estimatedUsd } = estimateOffer({ ...p, durationSeconds });
    const excluded = !p.available
      ? 'disabled'
      : worker && p.driver === 'e2b'
        ? 'unsupported-worker'
        : deadlineSeconds !== undefined && seconds > deadlineSeconds
          ? 'deadline'
          : maxEstimatedUsd !== undefined && estimatedUsd > maxEstimatedUsd
            ? 'price-limit'
            : (unavailable.get(p.id) ?? null);
    return { id: p.id, driver: p.driver, seconds, billedSeconds, estimatedUsd, excluded };
  });
  const byCost = (a, b) => a.estimatedUsd - b.estimatedUsd || a.seconds - b.seconds;
  const byTime = (a, b) => a.seconds - b.seconds || a.estimatedUsd - b.estimatedUsd;
  candidates.sort(
    (a, b) =>
      Number(!!a.excluded) - Number(!!b.excluded) || (policy === 'cheapest' ? byCost(a, b) : byTime(a, b)),
  );
  const selected = candidates.find((c) => !c.excluded) ?? null;
  const reason = !selected ? 'no-eligible-provider' : policy === 'cheapest' ? 'lowest-cost' : 'fastest';
  return { policy, durationSeconds, deadlineSeconds, maxEstimatedUsd, selected, reason, candidates };
}

export async function checkProvider(provider, { signal } = {}) {
  try {
    if (provider.driver === 'docker') {
      const { probeDocker } = await import('./docker.js');
      return (await probeDocker({ sshHost: provider.sshHost, signal })) ? null : 'unreachable';
    }
    if (provider.driver === 'modal') {
      if (!process.env.MODAL_TOKEN_ID?.trim() || !process.env.MODAL_TOKEN_SECRET?.trim())
        return 'missing-credentials';
      await import('modal');
      return null;
    }
    if (provider.driver === 'e2b') {
      if (!process.env.E2B_API_KEY?.trim()) return 'missing-credentials';
      const [major, minor] = process.versions.node.split('.').map(Number);
      if (major < 22 || (major === 22 && minor < 19)) return 'unsupported-node';
      await import('e2b');
      return null;
    }
    return 'unsupported-driver';
  } catch {
    return provider.driver === 'docker' ? 'unreachable' : 'sdk-unavailable';
  }
}

export async function routeCLI(o, save) {
  const config = await readProviders(o.providers);
  const options = {
    durationSeconds: o.duration === undefined ? 300 : Number(o.duration),
    worker: !!o.worker,
  };
  if (o.policy !== undefined) options.policy = o.policy;
  if (o.deadline !== undefined) options.deadlineSeconds = Number(o.deadline);
  if (o['max-usd'] !== undefined) options.maxEstimatedUsd = Number(o['max-usd']);
  const decision = rankProviders(config, options);
  const sample =
    (await realpath(o.providers)) === fileURLToPath(new URL('../examples/providers.json', import.meta.url));
  if (o.html) {
    const { routeReport } = await import('./route-report.js');
    // Reuse the exact pricing and ranking code in the self-contained report.
    // Provider connection details never leave the CLI.
    const logic = [numeric, limits, estimateOffer, rankProviders].map((fn) => fn.toString()).join('\n');
    save(o.html, routeReport(config, { ...options, sample }, logic));
  }
  if (o.json) console.log(JSON.stringify({ preview: true, sample, ...decision }, null, 2));
  else {
    console.log(
      'Remote estimate · ' +
        decision.durationSeconds +
        's baseline · ' +
        decision.policy +
        (decision.deadlineSeconds !== undefined ? ' · ' + decision.deadlineSeconds + 's deadline' : '') +
        (decision.maxEstimatedUsd !== undefined ? ' · $' + decision.maxEstimatedUsd + ' limit' : ''),
    );
    const width = Math.max(18, ...decision.candidates.map((c) => c.id.length + 2));
    console.log(
      'Provider'.padEnd(width) +
        'Driver'.padEnd(10) +
        'Finish'.padStart(10) +
        'Billed'.padStart(10) +
        'Est. USD'.padStart(14) +
        '   Decision',
    );
    for (const c of decision.candidates) {
      const status = c === decision.selected ? 'selected' : (c.excluded ?? 'eligible');
      console.log(
        c.id.padEnd(width) +
          c.driver.padEnd(10) +
          (Number(c.seconds.toFixed(2)) + 's').padStart(10) +
          (c.billedSeconds + 's').padStart(10) +
          (
            '$' +
            (c.estimatedUsd > 0 && c.estimatedUsd < 0.000001 ? '<0.000001' : c.estimatedUsd.toFixed(6))
          ).padStart(14) +
          '   ' +
          status,
      );
    }
    console.log(
      !decision.selected
        ? 'No eligible provider.'
        : decision.selected.id +
            ' wins on ' +
            (decision.policy === 'fastest' ? 'estimated finish time.' : 'estimated cost.'),
    );
    console.log(
      sample
        ? 'Illustrative rates and speeds. No capacity checks or jobs started.'
        : 'Offline preview using configured rates. No capacity checks or jobs started.',
    );
  }
  if (!decision.selected) process.exitCode = 3;
}
