import path from 'node:path';

// Use integer milliseconds so e.g. 0.1s + 0.2s never buys an extra billing unit.
function milliseconds(value, label, positive = false) {
  const ms = typeof value === 'number' ? Math.round(value * 1000) : NaN;
  if (!Number.isSafeInteger(ms) || value < 0 || (positive && ms < 1)) {
    throw new Error(`${label} must be ${positive ? 'at least 0.001' : 'a non-negative number of'} seconds`);
  }
  return ms;
}

function filePath(name, root) {
  if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Each test file needs a non-empty path without control characters');
  }
  const flavor = /^[A-Za-z]:[\\/]|^\\\\/.test(name) ? path.win32 : path.posix;
  const relative = flavor.isAbsolute(name) ? flavor.relative(root, name) : name;
  const file = path.posix.normalize(relative.replaceAll('\\', '/'));
  if (/^(?:\.{1,2}(?:\/|$)|[A-Za-z]:|\/|-)/.test(file) || file.endsWith('/')) {
    throw new Error(
      'Expected a file path inside the project root without a leading dash. Check the report workspace.',
    );
  }
  return file;
}

function duration(result) {
  const start = result?.startTime ?? result?.perfStats?.start;
  const end = result?.endTime ?? result?.perfStats?.end;
  if (Number.isFinite(start) && Number.isFinite(end)) return (end - start) / 1000;
  if (Number.isFinite(result?.perfStats?.runtime)) return result.perfStats.runtime / 1000;
  throw new Error('Test report is missing numeric startTime/endTime or perfStats timing data');
}

/** Accept file seconds or a Vitest/Jest JSON report with millisecond timings. */
export function parseTimings(data, root = process.cwd()) {
  const report = !Array.isArray(data);
  const rows = report ? data?.testResults : data;
  if (!Array.isArray(rows) || !rows.length) {
    throw new Error('Expected a non-empty array of {path, seconds} or a report with testResults');
  }
  const seen = new Set();
  return rows.map((row) => {
    const file = filePath(report ? row?.name : row?.path, root);
    if (seen.has(file)) throw new Error(`Duplicate test file: ${file}`);
    seen.add(file);
    const seconds = report ? duration(row) : row?.seconds;
    return { path: file, seconds: milliseconds(seconds, `Duration for ${file}`) / 1000 };
  });
}

function shardCount(count, key) {
  if (!Number.isInteger(count) || count < 1 || count > 256) {
    throw new Error(`${key} must be an integer from 1 to 256`);
  }
}

/** Model serial file execution within each concurrent job, with per-job setup and billing. */
export function planShards({
  files,
  maxShards = 8,
  setupSeconds = 20,
  targetSeconds,
  billingSeconds = 1,
  currentShards,
} = {}) {
  shardCount(maxShards, 'maxShards');
  if (currentShards !== undefined) shardCount(currentShards, 'currentShards');
  const setup = milliseconds(setupSeconds, 'setupSeconds');
  const target = milliseconds(targetSeconds, 'targetSeconds', true);
  const unit = milliseconds(billingSeconds, 'billingSeconds', true);
  const items = parseTimings(files)
    .map((file) => ({
      path: file.path,
      ms: Math.round(file.seconds * 1000),
    }))
    .sort((a, b) => b.ms - a.ms || (a.path < b.path ? -1 : 1));

  const limit = Math.min(maxShards, items.length);
  const total = items.reduce((sum, file) => sum + file.ms, 0);
  if (!Number.isSafeInteger(total + Math.max(limit, currentShards ?? 0) * (setup + unit))) {
    throw new Error('Durations exceed the supported range');
  }

  function pack(count) {
    const jobs = Array.from({ length: count }, (_, i) => ({ shard: i + 1, ms: setup, files: [] }));
    // Longest processing time first. Prefer emptier jobs on ties, including zero-time tests.
    for (const item of items) {
      let job = jobs[0];
      for (const next of jobs) {
        if (next.ms < job.ms || (next.ms === job.ms && next.files.length < job.files.length)) job = next;
      }
      job.files.push(item.path);
      job.ms += item.ms;
    }
    return jobs;
  }

  function estimate(count) {
    const jobs = pack(count);
    return {
      count,
      wallSeconds: Math.max(...jobs.map((job) => job.ms)) / 1000,
      runnerSeconds: (total + count * setup) / 1000,
      billedSeconds: jobs.reduce((sum, job) => sum + Math.ceil(job.ms / unit) * unit, 0) / 1000,
    };
  }

  const choices = Array.from({ length: limit }, (_, i) => estimate(i + 1));
  const eligible = choices.filter((choice) => choice.wallSeconds <= target / 1000);
  const meetsTarget = eligible.length > 0;
  const [recommended] = meetsTarget
    ? eligible.sort((a, b) => a.billedSeconds - b.billedSeconds || a.wallSeconds - b.wallSeconds)
    : [...choices].sort((a, b) => a.wallSeconds - b.wallSeconds || a.billedSeconds - b.billedSeconds);
  const include = pack(recommended.count).map(({ shard, ms, files }) => ({
    shard,
    files,
    seconds: ms / 1000,
  }));
  return {
    matrix: { include },
    choices,
    recommended,
    meetsTarget,
    current: currentShards === undefined ? null : (choices[currentShards - 1] ?? estimate(currentShards)),
  };
}
