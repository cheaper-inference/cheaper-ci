import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = (path) => fileURLToPath(new URL('../' + path, import.meta.url));
function cli(...args) {
  const run = spawnSync(process.execPath, [file('bin/cheaper-ci.js'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: '' },
  });
  return run;
}
function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cheaper-ci-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name) => join(dir, name);
}

test('offline demo produces a self-contained report, an applicable diff and a replayable snapshot', (t) => {
  const path = tmp(t);
  const result = cli(
    'demo',
    '--json',
    '--patch',
    path('fix.patch'),
    '--save',
    path('history.json'),
    '--html',
    path('report.html'),
  );
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.demo, true);
  assert.equal(output.changes.length, 3);
  assert.equal(output.patch, undefined);
  assert.equal(output.updatedSource, undefined);
  assert.match(readFileSync(path('report.html'), 'utf8'), /What would fit on your own hardware/);
  assert.match(readFileSync(path('fix.patch'), 'utf8'), /cache: npm/);
  const offline = cli('audit', '--input', path('history.json'), '--json');
  assert.deepEqual(JSON.parse(offline.stdout).stats, output.stats);
  const cap = cli('capacity', '--input', path('history.json'), '--label', 'ubuntu-latest', '--slots', '6');
  assert.equal(JSON.parse(cap.stdout).scenarios.length, 6);
});

test('refuses PR creation from fixtures and snapshots', () => {
  for (const args of [['demo'], ['audit', '--input', 'abc'], ['audit']]) {
    const result = cli(...args, '--open-pr');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /open-pr/);
  }
});

test('matrix output requires an exact current inventory', (t) => {
  const path = tmp(t);
  const times = file('examples/timings.json');
  const args = ['shards', '--input', times, '--target', '100', '--matrix'];
  assert.equal(cli(...args).status, 1);
  const files = JSON.parse(readFileSync(times)).map((row) => row.path);
  writeFileSync(path('inventory.json'), JSON.stringify(files));
  const result = cli(...args, '--inventory', path('inventory.json'));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout)
      .include.flatMap((row) => row.files)
      .sort(),
    files.sort(),
  );
  writeFileSync(path('inventory.json'), JSON.stringify([...files, 'new.test.js']));
  assert.equal(cli(...args, '--inventory', path('inventory.json')).status, 1);
});

test('shadow verification reports a missed failure and returns status 2', (t) => {
  const path = tmp(t);
  const args = ['select', '--input', file('examples/selection.json'), '--check'];
  const report = file('examples/full.json');
  assert.equal(cli(...args, report).status, 0);
  const full = JSON.parse(readFileSync(report));
  full.success = false;
  full.testResults.at(-1).status = 'failed';
  writeFileSync(path('failed.json'), JSON.stringify(full));
  const result = cli(...args, path('failed.json'));
  assert.equal(result.status, 2);
  assert.deepEqual(JSON.parse(result.stdout).check.missedFailures, ['test/search.test.js']);
});
