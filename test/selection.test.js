import test from 'node:test';
import assert from 'node:assert/strict';
import { selectTests, checkSelection } from '../src/selection.js';

const files = ['tests/ui.ts', 'tests/logos.ts', 'tests/api.ts'];
const coverage = {
  byTest: {
    'tests/ui.ts': ['src/page.ts', 'logo.svg', 'style.css', 'package.json'],
    'tests/logos.ts': ['logo.svg', 'branding.json', 'tests/ui.ts'],
    'tests/api.ts': ['lib/api.ts', 'vitest.config.ts'],
  },
  alwaysFull: ['branding.json'],
};
const choose = (...changed) => selectTests({ files, changed, coverage });
const plan = choose('style.css');
const report = (...statuses) => ({
  testResults: statuses.map((status, index) => ({ name: '/repo/' + files[index], status })),
});

test('maps non-code assets and unions exact dependencies with directly changed tests', () => {
  assert.equal(plan.mode, 'subset');
  assert.deepEqual(plan.files, [files[0]]);
  assert.deepEqual(choose('logo.svg').files, files.slice(0, 2));
  assert.deepEqual(choose('tests/ui.ts').files, files.slice(0, 2));
  assert.deepEqual(choose('src/page.ts', 'tests/api.ts').files, [files[0], files[2]]);
  assert.deepEqual(choose('logo.svg', 'tests/api.ts').files, files);
  assert.deepEqual(choose('lib/logo.svg', 'style.css').unmapped, ['lib/logo.svg']);
});

test('unknown changes, global config and alwaysFull cannot narrow a suite', () => {
  for (const changed of [
    [],
    ['package.json'],
    ['vitest.config.ts'],
    ['branding.json'],
    ['unknown.ts', 'src/page.ts'],
  ]) {
    const result = choose(...changed);
    assert.equal(result.mode, 'full');
    assert.deepEqual(result.files, files);
    assert.ok(result.reasons.length);
  }
});

test('falls back for new tests, stale mappings and missing coverage', () => {
  for (const options of [
    { files, coverage: undefined },
    { files, coverage: { byTest: {} } },
    { files, coverage: { byTest: { ...coverage.byTest, 'tests/api.ts': [] } } },
    { files: files.slice(0, 2), coverage },
    { files: files.concat('tests/new.ts'), coverage },
    { files: [files[0], files[1], 'tests/new.ts'], coverage },
  ]) {
    const result = selectTests({ ...options, changed: ['style.css'] });
    assert.equal(result.mode, 'full');
    assert.deepEqual(result.files, options.files);
  }
});

test('rejects malformed input, duplicate tests and paths outside the project', () => {
  for (const overrides of [
    { files: [] },
    { files: [...files, './tests/ui.ts'] },
    { coverage: [] },
    { changed: 'style.css' },
    { changed: ['/etc/passwd'] },
    { changed: ['../foo'] },
    { changed: ['C:\\repo\\foo'] },
    { coverage: { byTest: { bad: 'style.css' } } },
    { coverage: { alwaysFull: '*' } },
  ]) {
    assert.throws(() => selectTests({ files, changed: ['style.css'], coverage, ...overrides }));
  }
});

test('an independently run suite can establish a missed failure even with complete results', () => {
  const shadow = checkSelection(plan, report('failed', 'passed', 'failed'), '/repo');
  assert.equal(shadow.complete, true);
  assert.deepEqual(shadow.failedFiles, [files[0], files[2]]);
  assert.deepEqual(shadow.missedFailures, [files[2]]);
  const green = checkSelection(plan, report('passed', 'passed', 'passed'), '/repo');
  assert.equal(green.complete, true);
  assert.deepEqual(green.missedFailures, []);
});

test('partial results keep observed misses separate from unidentified failures and inventory drift', () => {
  const result = report('passed', 'failed');
  result.testResults.push({ name: 'extra.ts', status: 'failed' });
  const shadow = checkSelection(plan, result, '/repo');
  assert.equal(shadow.complete, false);
  assert.deepEqual(shadow.missedFailures, [files[1]]);
  assert.deepEqual(shadow.missingFiles, [files[2]]);
  assert.deepEqual(shadow.unexpectedFiles, ['extra.ts']);
});

test('skipped, contradictory, duplicate or interrupted reports are not complete evaluations', () => {
  const clean = report('passed', 'passed', 'passed');
  const duplicate = { testResults: [...clean.testResults, clean.testResults[0]] };
  for (const data of [
    report('passed', 'pending', 'passed'),
    duplicate,
    { ...clean, wasInterrupted: true },
    { ...clean, success: false },
    { ...clean, numPendingTests: 3 },
    { ...clean, numPassedTests: 3, numFailedTests: 0, numTotalTests: 4 },
    report(),
  ]) {
    assert.equal(checkSelection(plan, data, '/repo').complete, false);
  }
  clean.testResults[1].assertionResults = [{ status: 'failed' }];
  const shadow = checkSelection(plan, clean, '/repo');
  assert.equal(shadow.complete, false);
  assert.deepEqual(shadow.unverifiedFiles, [files[1]]);
  assert.deepEqual(shadow.missedFailures, [files[1]]);
  assert.throws(() => checkSelection(plan, {}));
  assert.throws(() => checkSelection(plan, clean, '/wrong-root'));
});
