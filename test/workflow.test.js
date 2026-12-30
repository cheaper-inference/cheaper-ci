import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { inspectWorkflow } from '../src/workflow.js';

const workflow = `name: CI
on: pull_request
permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4 # keep this
        with:
          node-version: '22'
      - run: npm ci
      - run: npm test
`;

function apply(t, source, file = 'ci.yml') {
  const inspected = inspectWorkflow(source, file);
  assert.ok(inspected.patch);
  const cwd = mkdtempSync(join(process.cwd(), '.patch-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const target = join(cwd, '.github', 'workflows', file);
  mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true });
  writeFileSync(target, source);
  const git = (...args) => execFileSync('git', args, { cwd, input: inspected.patch });
  git('init', '--quiet');
  git('apply', '--check', '-');
  git('apply', '-');
  assert.equal(readFileSync(target, 'utf8'), inspected.updatedSource);
  assert.equal(inspectWorkflow(inspected.updatedSource, file).patch, null);
  return inspected;
}

test('generated Git patch only adds PR concurrency and npm caching', (t) => {
  const { updatedSource, findings, changes } = apply(t, workflow);
  const expected = parse(workflow);
  expected.concurrency = {
    group: 'cheaper-ci-ci.yml-pr-${{ github.event.pull_request.number }}',
    'cancel-in-progress': true,
  };
  expected.jobs.test.steps[1].with.cache = 'npm';
  assert.deepEqual(parse(updatedSource), expected);
  assert.match(updatedSource, /# keep this\n/);
  assert.match(updatedSource, /node-version: '22'/);
  assert.match(findings[1].detail, /package-lock.json/);
  assert.equal(changes.length, 2);
});

test('patch handles adjacent edits, no setup inputs, and no final newline', (t) => {
  const short = workflow.replace("        with:\n          node-version: '22'\n", '').trimEnd();
  const { updatedSource } = apply(t, short);
  assert.match(updatedSource, /with:\n          cache: npm/);
  assert.equal(updatedSource.endsWith('\n'), false);
});

test('multiple jobs keep their tests, comments and CRLF endings', (t) => {
  const source = (
    workflow + workflow.slice(workflow.indexOf('  test:')).replace('test:', 'lint:')
  ).replaceAll('\n', '\r\n');
  const { updatedSource } = apply(t, source, 'node-ci.yaml');
  assert.equal(updatedSource.match(/cache: npm/g).length, 2);
  assert.equal(updatedSource.match(/# keep this/g).length, 2);
  assert.doesNotMatch(updatedSource, /(?<!\r)\n/);
});

test('mixed triggers and existing concurrency retain their scheduling', () => {
  for (const on of ['on: [pull_request, push]', 'on: push', 'on: pull_request\nconcurrency: ci-test']) {
    const source = workflow.replace('on: pull_request', on);
    const { updatedSource } = inspectWorkflow(source, 'ci.yml');
    assert.equal(updatedSource.replace('          cache: npm\n', ''), source);
  }
});

test('leaves explicit caching and setup-node automatic caching choices intact', () => {
  const mixed = workflow.replace('on: pull_request', 'on: [pull_request, push]');
  for (const source of [
    mixed.replace('node-version:', 'cache: npm\n          node-version:'),
    mixed.replace('node-version:', 'package-manager-cache: false\n          node-version:'),
    mixed.replace('setup-node@v4', 'setup-node@v5'),
    mixed.replace('setup-node@v4', 'setup-node@v6'),
  ])
    assert.equal(inspectWorkflow(source, 'ci.yml').patch, null);
});

test('unsupported paths, YAML, permissions, deployment and shell syntax produce no patch', () => {
  for (const file of [
    '../ci.yml',
    'ci.yml\n+++ b/file.yml',
    'release.yml',
    'ci;$USER.yml',
    '${{ name }}.yaml',
  ]) {
    assert.equal(inspectWorkflow(workflow, file).patch, null);
  }
  for (const source of [
    'jobs: [',
    workflow + '---\nname: CI\n',
    workflow + 'name: duplicate\n',
    workflow.replace('steps:', 'steps: &actions'),
    workflow.replace('on: pull_request', 'on: pull_request_target'),
    workflow.replace('contents: read', 'contents: write'),
    workflow.replace('npm test', 'npm run deploy'),
    workflow.replace('npm ci', 'npm ci && npm publish'),
    workflow.replace('npm ci', 'npm ci --prefix app'),
    workflow.replace('npm ci', '[npm ci]'),
    workflow.replace('npm test', '{toString: 123}'),
    workflow.replace('npm ci', 'npm ci\n        working-directory: app'),
    workflow.replace("node-version: '22'", 'node-version: ${{ matrix.node }}'),
    workflow.replace('actions/checkout@v4', 'actions/checkout@v4\n        with:\n          path: app'),
    workflow + '  publish:\n    uses: ./.github/workflows/publish.yml\n',
    workflow.replace('  test:', '  deploy:'),
    workflow.replace('npm test', 'npm test $(echo bad)'),
  ]) {
    const result = inspectWorkflow(source, 'ci.yml');
    assert.equal(result.patch, null, source);
    assert.equal(result.updatedSource, null);
    assert.deepEqual(result.changes, []);
  }
});
