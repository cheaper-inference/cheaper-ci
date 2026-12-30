import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isPair, LineCounter, parseDocument, visit } from 'yaml';

const mapping = (value) => value && typeof value === 'object' && !Array.isArray(value);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const only = (value, keys) => mapping(value) && Object.keys(value).every((key) => keys.includes(key));
const readOnly = (value) =>
  value === undefined ||
  value === 'read-all' ||
  (mapping(value) && Object.values(value).every((scope) => ['read', 'none'].includes(scope)));
const ordinaryName = (name) =>
  name === undefined ||
  (typeof name === 'string' && !/deploy|publish|release|promote|production|migration|\$\{\{/i.test(name));

function supportedTriggers(on) {
  const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
  if (!events.length || events.some((event) => !['pull_request', 'push'].includes(event))) return null;
  if (
    mapping(on) &&
    Object.values(on).some(
      (filters) =>
        filters !== null && !only(filters, ['branches', 'branches-ignore', 'paths', 'paths-ignore']),
    )
  )
    return null;
  return events;
}

// Match a small positive list. A single unfamiliar job makes workflow-wide
// cancellation unsafe, including reusable workflows and custom shell steps.
function simpleJob(id, job) {
  if (
    !/^[a-zA-Z_][\w-]*$/.test(id) ||
    !ordinaryName(id) ||
    !only(job, ['name', 'runs-on', 'steps', 'permissions', 'timeout-minutes', 'needs', 'concurrency']) ||
    !ordinaryName(job.name) ||
    !readOnly(job.permissions) ||
    !matches(job['runs-on'], /^ubuntu-(latest|\d{2}\.\d{2})$/) ||
    !Array.isArray(job.steps)
  )
    return false;

  const [checkout, setup, install, ...checks] = job.steps;
  if (!job.steps.every((step) => mapping(step) && ordinaryName(step.name))) return false;
  if (
    !only(checkout, ['name', 'uses']) ||
    !matches(checkout.uses, /^actions\/checkout@v[456]$/) ||
    !only(setup, ['name', 'uses', 'with']) ||
    !matches(setup.uses, /^actions\/setup-node@v[456]$/) ||
    !only(install, ['name', 'run']) ||
    !matches(install.run, /^npm ci( --(no-audit|no-fund|prefer-offline|ignore-scripts))*$/)
  )
    return false;
  if (setup.with !== undefined) {
    if (!only(setup.with, ['node-version', 'cache', 'package-manager-cache'])) return false;
    const version = setup.with['node-version'];
    if (version !== undefined && !Number.isFinite(version) && !matches(version, /^(v?[0-9x.]+|lts\/\*)$/))
      return false;
  }
  return (
    checks.length > 0 &&
    checks.every(
      (step) =>
        only(step, ['name', 'run']) &&
        matches(step.run, /^npm (test|run (test(:unit|:ci)?|lint|build|type-?check|check|format:check))$/),
    )
  );
}

// Insert whole lines at YAML source positions. Do not reserialize the workflow.
// Context is bounded so unrelated parts of the workflow stay out of the patch.
function render(source, workflow, insertions) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(eol);
  const terminated = source.endsWith(eol);
  if (terminated) lines.pop();
  const updated = [...lines];
  const hunks = [];
  for (const edit of insertions.sort((a, b) => a.at - b.at)) {
    const start = Math.max(edit.at - 3, 0);
    const end = Math.min(edit.at + 3, lines.length);
    if (!hunks.length || hunks.at(-1).end < start) hunks.push({ start, edits: [] });
    hunks.at(-1).edits.push(edit);
    hunks.at(-1).end = end;
  }
  const file = '.github/workflows/' + workflow;
  let patch = `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n`;
  let offset = 0;
  for (const { start, end, edits } of hunks) {
    const count = end - start;
    const added = edits.reduce((total, edit) => total + edit.lines.length, 0);
    patch += `@@ -${start + 1},${count} +${start + offset + 1},${count + added} @@\n`;
    let cursor = start;
    for (const edit of edits) {
      while (cursor < edit.at) patch += ' ' + lines[cursor++] + eol;
      updated.splice(edit.at + offset, 0, ...edit.lines);
      for (const line of edit.lines) patch += '+' + line + eol;
      offset += edit.lines.length;
    }
    while (cursor < end) patch += ' ' + lines[cursor++] + eol;
    if (end === lines.length && !terminated) patch += '\\ No newline at end of file\n';
  }
  return { patch, updatedSource: updated.join(eol) + (terminated ? eol : '') };
}

export function inspectWorkflow(source, workflow) {
  const findings = [];
  const changes = [];
  const skip = (detail) => ({
    findings: detail ? [{ title: 'Manual review needed', detail }] : findings,
    changes: [],
    patch: null,
    updatedSource: null,
  });
  if (
    typeof workflow !== 'string' ||
    !/^[A-Za-z0-9_][\w.-]*\.ya?ml$/.test(workflow) ||
    typeof source !== 'string' ||
    /\r(?!\n)/.test(source) ||
    (source.includes('\r') && /(^|[^\r])\n/.test(source))
  ) {
    return skip('Use a workflow basename and a YAML file with consistent line endings.');
  }
  const counter = new LineCounter();
  const doc = parseDocument(source, { lineCounter: counter });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents) || doc.contents.flow) {
    return skip('Expected a single block-style YAML workflow without parse errors.');
  }
  let unsupported = false;
  visit(doc, (_, node) => {
    if (
      isAlias(node) ||
      node?.anchor ||
      node?.tag ||
      (isPair(node) && (typeof node.key?.value !== 'string' || node.key.value === '<<'))
    )
      unsupported = true;
  });
  if (unsupported) return skip('Anchors, tags and complex YAML keys require manual review.');
  const expected = doc.toJS();
  const events = supportedTriggers(expected.on);
  if (
    !events ||
    !ordinaryName(workflow) ||
    !ordinaryName(expected.name) ||
    !only(expected, ['name', 'on', 'permissions', 'jobs', 'concurrency']) ||
    !readOnly(expected.permissions) ||
    !mapping(expected.jobs) ||
    !Object.keys(expected.jobs).length ||
    !Object.entries(expected.jobs).every(([id, job]) => simpleJob(id, job))
  ) {
    return skip('Automatic edits are limited to simple npm checks on GitHub-hosted Ubuntu runners.');
  }

  const edits = [];
  const position = (node) => counter.linePos(node.range[0]);
  if (
    events.length === 1 &&
    events[0] === 'pull_request' &&
    !('concurrency' in expected) &&
    !Object.values(expected.jobs).some((job) => 'concurrency' in job)
  ) {
    const group = 'cheaper-ci-' + workflow + '-pr-${{ github.event.pull_request.number }}';
    const key = doc.contents.items.find((pair) => pair.key.value === 'jobs').key;
    edits.push({
      at: position(key).line - 1,
      lines: ['concurrency:', '  group: ' + group, '  cancel-in-progress: true', ''],
    });
    expected.concurrency = { group, 'cancel-in-progress': true };
    changes.push('Cancel superseded runs on the same pull request');
    findings.push({
      title: 'Overlapping PR runs can compete for runners',
      detail:
        'Cancel older runs when a new commit arrives on the same PR. Check that every script is safe to interrupt.',
    });
  }

  for (const [id, job] of Object.entries(expected.jobs)) {
    const setup = job.steps[1];
    if (setup.with && ('cache' in setup.with || 'package-manager-cache' in setup.with)) continue;
    if (setup.uses !== 'actions/setup-node@v4') {
      findings.push({
        title: `Check automatic npm caching in ${id}`,
        detail:
          'This setup-node version can enable caching from package.json. Verify cache hits in the job logs.',
      });
      continue;
    }
    const node = doc.getIn(['jobs', id, 'steps', 1]);
    const inputs = node.get('with');
    if (node.flow || inputs?.flow) continue;
    const { line, col } = position(inputs ?? node.items.find((pair) => pair.key.value === 'uses').key);
    const indent = ' '.repeat(col - 1);
    edits.push(
      inputs
        ? { at: line, lines: [indent + 'cache: npm'] }
        : { at: line, lines: [indent + 'with:', indent + '  cache: npm'] },
    );
    setup.with ??= {};
    setup.with.cache = 'npm';
    changes.push(`Cache npm downloads in ${id}`);
    findings.push({
      title: `No npm download cache configured in ${id}`,
      detail:
        'Confirm a single package-lock.json at the repository root. The cache stores npm downloads. npm ci still runs.',
    });
  }

  if (!edits.length) return skip();
  const result = render(source, workflow, edits);
  const after = parseDocument(result.updatedSource);
  if (after.errors.length || after.warnings.length || !isDeepStrictEqual(after.toJS(), expected)) {
    return skip('This YAML layout could not be changed without affecting other settings.');
  }
  return { findings, changes, ...result };
}
