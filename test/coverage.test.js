import assert from 'node:assert/strict';
import test from 'node:test';
import { importCoverage } from '../src/coverage.js';
import { selectTests } from '../src/selection.js';

const hit = { s: { 0: 1 } };
const reports = {
  'tests/b.ts': { 'src/api.ts': hit },
  '/repo/tests/a.ts': {
    '/repo/src/a.ts': { path: '/repo/src/a.ts', statementMap: { 0: {} }, s: { 0: 2 }, f: {}, b: {} },
    'src/b.ts': { f: { 0: 1 } },
    'src/c.ts': { b: { 0: [0, 2] } },
    'src/api.ts': { s: { 0: 0 }, f: { 0: 0 }, b: { 0: [0, 0] } },
  },
};

test('produces a deterministic selection map from actual per-test hits and explicit assets', () => {
  const coverage = importCoverage(
    {
      byTest: reports,
      assets: { './tests/a.ts': ['logo.svg', 'src/a.ts', 'style.css', 'logo.svg'] },
      alwaysFull: ['tools/setup.sh', './package-lock.json'],
    },
    '/repo',
  );
  assert.deepEqual(coverage, {
    byTest: {
      'tests/a.ts': ['logo.svg', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'style.css'],
      'tests/b.ts': ['src/api.ts'],
    },
    alwaysFull: ['package-lock.json', 'tools/setup.sh'],
  });
  assert.deepEqual(Object.keys(coverage.byTest), ['tests/a.ts', 'tests/b.ts']);
  const select = (changed) =>
    selectTests({ files: Object.keys(coverage.byTest), changed: [changed], coverage });
  assert.deepEqual(select('style.css').files, ['tests/a.ts']);
  assert.deepEqual(select('src/api.ts').files, ['tests/b.ts']);
  assert.equal(select('tools/setup.sh').mode, 'full');
});

test('normalizes absolute Windows checkout paths without access to the checkout', () => {
  assert.deepEqual(
    importCoverage(
      {
        byTest: { 'D:\\repo\\tests\\test.ts': { 'D:\\repo\\src\\app.ts': hit } },
      },
      'D:\\repo',
    ),
    { byTest: { 'tests/test.ts': ['src/app.ts'] }, alwaysFull: [] },
  );
});

test('empty or unhit reports force full-suite selection even with asset hints', () => {
  for (const empty of [{}, { 'src/z.ts': { s: { 0: 0 } } }]) {
    const coverage = importCoverage(
      {
        byTest: { ...reports, 'tests/c.ts': empty },
        assets: { 'tests/c.ts': ['src/style.css'] },
      },
      '/repo',
    );
    assert.deepEqual(coverage.byTest['tests/c.ts'], []);
    assert.equal(
      selectTests({ files: Object.keys(coverage.byTest), changed: ['src/a.ts'], coverage }).mode,
      'full',
    );
  }
});

test('rejects missing, corrupt or ambiguous Istanbul data, even after a valid hit', () => {
  for (const input of [
    null,
    {},
    { byTest: [] },
    { byTest: {} },
    { byTest: { test: null } },
    { byTest: reports, assets: { 'other.ts': [] } },
    { byTest: { ...reports, './tests/b.ts': {} } },
    { byTest: reports, alwaysFull: 'foo' },
  ]) {
    assert.throws(() => importCoverage(input, '/repo'));
  }
  for (const bad of [
    null,
    {},
    { path: 'different.ts', ...hit },
    { s: [] },
    { b: { 0: 2 } },
    { statementMap: { 0: {}, 1: {} }, ...hit },
    { ...hit, f: { 0: -1 } },
    { ...hit, b: { 0: ['1'] } },
  ]) {
    assert.throws(() => importCoverage({ byTest: { test: { 'source.ts': bad } } }));
  }
});

test('rejects remote references, traversal, and outside paths in every input channel', () => {
  assert.throws(() => importCoverage({ byTest: { test: {} } }, 'https://host/repo'));
  for (const name of [
    '../outside',
    'src/../x',
    '/repo-other/src',
    '//elsewhere/a',
    'https://host/a',
    'file:///repo/src',
    'git@host:repo',
    'C:\\elsewhere\\src.ts',
    'src/a\0b',
    '--help',
  ]) {
    for (const input of [
      { byTest: { [name]: {} } },
      { byTest: { test: { [name]: hit } } },
      { byTest: reports, assets: { 'tests/b.ts': [name] } },
      { byTest: reports, alwaysFull: [name] },
    ]) {
      assert.throws(() => importCoverage(input, '/repo'), name);
    }
  }
});
