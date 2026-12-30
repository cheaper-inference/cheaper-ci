import path from 'node:path';

function filename(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Expected a nonempty relative file path without control characters');
  }
  const name = value.replaceAll('\\', '/').replace(/^\.\//, '');
  if (/^[A-Za-z]:|^-/.test(name) || name.split('/').some((p) => !p || p === '.' || p === '..')) {
    throw new Error('Expected a project-relative file path without traversal or a leading dash');
  }
  return name;
}

function paths(values, label) {
  if (!Array.isArray(values)) throw new Error(`${label} must be an array of paths`);
  const list = Array.from(values, filename);
  if (new Set(list).size !== list.length) throw new Error(`Duplicate path in ${label}`);
  return list;
}

// Even mapped configuration can change how the entire suite is discovered or run.
const globalInput =
  /(^|\/)(?:\.github\/(?:actions|workflows)\/|package(?:-lock)?\.json$|npm-shrinkwrap\.json$|yarn\.lock$|pnpm-(?:lock|workspace)\.yaml$|bun\.lockb?$|\.npmrc$|\.env(?:\.|$)|[jt]sconfig(?:\..*)?\.json$|(?:[^/]+\.)?config\.[^/]+$|(?:jest|vitest)\.(?:setup|workspace)\.)/i;

/** Suggest a subset only when every change has an explicit relationship to current tests. */
export function selectTests({ files, changed, coverage } = {}) {
  const inventory = paths(files, 'files');
  if (!inventory.length) throw new Error('Expected a non-empty current test inventory');
  const current = new Set(inventory);
  const changes = paths(changed, 'changed');
  const map = coverage?.byTest;
  for (const obj of [coverage, map]) {
    if (obj != null && (typeof obj !== 'object' || Array.isArray(obj)))
      throw new Error('Expected coverage.byTest as an object');
  }
  const always = new Set(
    paths(coverage?.alwaysFull === undefined ? [] : coverage.alwaysFull, 'alwaysFull'),
  );
  const known = new Set(),
    selected = new Set(),
    tracked = new Set();
  let emptyMapping = false;
  const touched = new Set(changes);
  for (const [key, dependencies] of Object.entries(map ?? {})) {
    const test = filename(key);
    if (known.has(test)) throw new Error('Duplicate test in coverage.byTest');
    known.add(test);
    const sources = paths(dependencies, key);
    if (!sources.length) emptyMapping = true;
    for (const source of sources) {
      if (current.has(test) && touched.has(source)) {
        tracked.add(source);
        selected.add(test);
      }
    }
  }

  const reasons = [],
    unmapped = [];
  if (!changes.length) reasons.push('No changed files were provided.');
  if (!known.size || emptyMapping) reasons.push('Test coverage is missing or contains empty mappings.');
  else if (known.size !== current.size || inventory.some((test) => !known.has(test))) {
    reasons.push('Coverage is stale or missing tests from the current inventory.');
  }
  for (const file of changes) {
    if (current.has(file)) selected.add(file);
    if (always.has(file) || globalInput.test(file)) reasons.push(`Full suite required by ${file}.`);
    else if (!current.has(file) && !tracked.has(file)) unmapped.push(file);
  }
  if (unmapped.length) reasons.push('One or more changed files have no test mapping.');
  if (!reasons.length && selected.size === inventory.length) reasons.push('All tests are affected.');
  const mode = reasons.length ? 'full' : 'subset';
  if (mode === 'subset') reasons.push('Selected changed tests and tests tracking changed files.');
  return {
    mode,
    files: inventory.filter((file) => mode === 'full' || selected.has(file)),
    reasons,
    unmapped,
    inventory,
  };
}

/** Compare a proposal to an independently executed full run. Missing results are never passes. */
export function checkSelection(plan, report, root = process.cwd()) {
  const inventory = paths(plan?.inventory, 'plan.inventory');
  const expected = new Set(inventory),
    selected = new Set(paths(plan?.files, 'plan.files'));
  if (!selected.size || [...selected].some((file) => !expected.has(file)))
    throw new Error('Invalid test selection');
  if (!Array.isArray(report?.testResults)) throw new Error('Expected a full test report with testResults');
  const seen = new Set(),
    failed = new Set(),
    unverified = new Set();
  for (const result of report.testResults) {
    const name = result?.name;
    if (typeof name !== 'string') throw new Error('Expected a test result with a file name');
    const flavor = /^[A-Za-z]:[\\/]|^\\\\/.test(name) ? path.win32 : path.posix;
    const file = filename(flavor.isAbsolute(name) ? flavor.relative(root, name) : name);
    const assertions = result.assertionResults ?? [];
    if (!Array.isArray(assertions)) throw new Error('Expected an array of assertionResults');
    const failedAssertion = assertions.some((a) => a?.status === 'failed');
    if (result.status === 'failed' || failedAssertion) failed.add(file);
    if (
      seen.has(file) ||
      !['passed', 'failed'].includes(result.status) ||
      (result.status === 'passed' && result.assertionResults?.length === 0) ||
      assertions.some((a) => !['passed', 'failed'].includes(a?.status)) ||
      (failedAssertion && result.status !== 'failed')
    )
      unverified.add(file);
    seen.add(file);
  }
  const failedFiles = [...failed];
  const missedFailures = failedFiles.filter((file) => expected.has(file) && !selected.has(file));
  const missingFiles = inventory.filter((file) => !seen.has(file));
  const unexpectedFiles = [...seen].filter((file) => !expected.has(file));
  const unverifiedFiles = [...unverified];
  const reasons = [];
  if (missingFiles.length || unexpectedFiles.length)
    reasons.push('Report files differ from the planned inventory.');
  if (unverifiedFiles.length) reasons.push('Duplicate, skipped, inconsistent or incomplete test results.');
  if (
    report.wasInterrupted ||
    report.interrupted ||
    report.numPendingTests ||
    report.numTodoTests ||
    report.numPendingTestSuites
  ) {
    reasons.push('Run reported interruption or unexecuted tests.');
  }
  if (
    Number.isInteger(report.numTotalTests) &&
    Number.isInteger(report.numPassedTests) &&
    Number.isInteger(report.numFailedTests) &&
    report.numTotalTests !== report.numPassedTests + report.numFailedTests
  ) {
    reasons.push('Test count differs from the number of passed and failed tests.');
  }
  if (
    (report.success === false && !failed.size) ||
    (report.success === true && failed.size) ||
    (report.numFailedTests > 0 && !failed.size)
  )
    reasons.push('Report outcome disagrees with file results.');
  return {
    complete: reasons.length === 0,
    missedFailures,
    failedFiles,
    missingFiles,
    unexpectedFiles,
    unverifiedFiles,
    reasons,
  };
}
