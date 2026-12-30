import path from 'node:path';

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

// Resolve report names lexically. Neither file contents nor referenced scripts are loaded.
function relativeFile(name, root) {
  if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('Expected a valid file name in coverage');
  }
  const file = name.replaceAll('\\', '/').replace(/^\.\//, '');
  const windows = /^[A-Za-z]:\//.test(file);
  if (
    file.includes('//') ||
    file.endsWith('/') ||
    (windows ? file.slice(2) : file).includes(':') ||
    file.split('/').some((part) => part === '..' || part === '.')
  ) {
    throw new Error('Expected a local coverage path without traversal');
  }
  const flavor = windows ? path.win32 : path.posix;
  const relative = flavor.isAbsolute(file) ? flavor.relative(root, file).replaceAll('\\', '/') : file;
  if (/^[-/]|:/.test(relative) || relative.split('/').some((part) => !part || part === '..')) {
    throw new Error('Coverage file must be inside the project root');
  }
  return relative;
}

function wasHit(record) {
  object(record, 'Istanbul file coverage');
  let found = false,
    hit = false;
  // Validate all counters, even after a hit. Partial or malformed maps must not silently narrow CI.
  for (const [key, metadata] of [['s', 'statementMap'], ['f', 'fnMap'], ['b', 'branchMap'], ['bT']]) {
    const counters = record[key];
    if (metadata && record[metadata] !== undefined) {
      const map = object(record[metadata], metadata);
      if (Object.keys(map).some((i) => !Object.hasOwn(counters ?? {}, i))) {
        throw new Error('Istanbul map is missing counters');
      }
    }
    if (counters === undefined) continue;
    found = true;
    for (const [id, count] of Object.entries(object(counters, 'Istanbul counters'))) {
      const values = key.startsWith('b') ? count : [count];
      if (!/^\d+$/.test(id) || !Array.isArray(values)) throw new Error('Invalid Istanbul counter');
      for (const n of values) {
        if (!Number.isSafeInteger(n) || n < 0)
          throw new Error('Expected nonnegative integer Istanbul counters');
        if (n > 0) hit = true;
      }
    }
  }
  if (!found) throw new Error('Missing Istanbul file counters');
  return hit;
}

/** Build a selection map from one independent Istanbul coverage-final.json per test file. */
export function importCoverage(data, root = process.cwd()) {
  if (typeof root !== 'string' || !root.trim()) throw new Error('Expected a project root');
  const local = root.replaceAll('\\', '/').replace(/^[A-Za-z]:\//, '/');
  if (local.includes(':') || local.startsWith('//') || /[\x00-\x1f\x7f]/.test(root)) {
    throw new Error('Expected a local project root');
  }
  const normalize = (name) => relativeFile(name, root);
  const list = (values) => {
    if (!Array.isArray(values)) throw new Error('Expected an array of coverage paths');
    return [...new Set(Array.from(values, normalize))].sort();
  };
  const { byTest, assets = {}, alwaysFull = [] } = object(data, 'Coverage input');
  const reports = new Map();
  for (const [test, report] of Object.entries(object(byTest, 'byTest'))) {
    const file = normalize(test);
    if (reports.has(file)) throw new Error('Duplicate coverage report for a test');
    const sources = new Set();
    for (const [key, record] of Object.entries(object(report, 'Per-test Istanbul report'))) {
      const source = normalize(key);
      if (record?.path !== undefined && normalize(record.path) !== source) {
        throw new Error('Istanbul source key does not match the recorded path');
      }
      if (wasHit(record)) sources.add(source);
    }
    reports.set(file, sources);
  }
  if (!reports.size) throw new Error('Expected per-test coverage in byTest');
  for (const [key, entries] of Object.entries(object(assets, 'assets'))) {
    const sources = reports.get(normalize(key));
    if (!sources) throw new Error('Assets refer to a test without an Istanbul report');
    // Empty reports stay empty, forcing a full run even when asset hints are present.
    const extra = list(entries);
    if (sources.size) for (const source of extra) sources.add(source);
  }
  return {
    byTest: Object.fromEntries(
      [...reports.keys()].sort().map((key) => [key, [...reports.get(key)].sort()]),
    ),
    alwaysFull: list(alwaysFull),
  };
}
