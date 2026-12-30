import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { openDraft } from '../src/pr.js';
import { inspectWorkflow } from '../src/workflow.js';

const repo = 'org/sample';
const root = `repos/${repo}`;
const workflow = 'ci.yml';
const source = `# PRIVATE
on: pull_request
jobs:
  unit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
      - run: npm ci
      - run: npm test
`;
const input = { repo, workflow, source, ...inspectWorkflow(source, workflow) };
const [head, tree, github, dir, blob, edited, commit] = [...'1234567'].map((x) => x.repeat(40));
const html = `https://github.com/${repo}/pull/10`;

function githubMock(t, override = () => undefined) {
  const calls = [];
  const responses = {
    [root]: { default_branch: 'stable/next', full_name: repo },
    [`${root}/branches/stable%2Fnext`]: {
      name: 'stable/next',
      commit: { sha: head, commit: { tree: { sha: tree } } },
    },
    [`${root}/git/trees/${tree}`]: { tree: [{ path: '.github', type: 'tree', sha: github }] },
    [`${root}/git/trees/${github}`]: { tree: [{ path: 'workflows', type: 'tree', sha: dir }] },
    [`${root}/git/trees/${dir}`]: { tree: [{ path: workflow, type: 'blob', mode: '100755', sha: blob }] },
    [`${root}/git/blobs/${blob}`]: { encoding: 'base64', content: Buffer.from(source).toString('base64') },
    [`${root}/git/trees`]: { sha: edited },
    [`${root}/git/commits`]: { sha: commit },
    [`${root}/pulls`]: { number: 10, draft: true, html_url: html },
  };
  t.mock.method(childProcess, 'execFile', (command, args, options, callback) => {
    const endpoint = args.at(-1);
    const method = args[2];
    const send = (body) => {
      calls.push({ command, args, method, endpoint, body, shell: options.shell });
      const fallback = endpoint.includes('matching-refs/')
        ? []
        : endpoint.endsWith('/git/refs')
          ? { ref: body.ref, object: { sha: body.sha } }
          : responses[endpoint];
      const result = override(endpoint, body) ?? fallback;
      if (result instanceof Error) return callback(result, 'PRIVATE', result.message);
      callback(null, JSON.stringify(result), '');
    };
    const stdin = new PassThrough();
    if (method === 'POST') {
      let raw = '';
      stdin.on('data', (data) => {
        raw += data;
      });
      stdin.on('end', () => send(JSON.parse(raw)));
    } else {
      send();
    }
    return { stdin };
  });
  return { calls, writes: () => calls.filter((call) => call.method !== 'GET') };
}

test('creates only a workflow tree, a single-parent commit, a fresh ref and a draft PR', async (t) => {
  const { calls, writes } = githubMock(t);
  assert.equal(await openDraft(input), html);
  for (const { command, args, shell, method } of calls) {
    assert.equal(command, 'gh');
    assert.ok(!shell);
    assert.doesNotMatch(args.join(' '), /PRIVATE/);
    assert.deepEqual(args.slice(0, 3), ['api', '--method', method]);
    if (method === 'POST') assert.deepEqual(args.slice(3, 5), ['--input', '-']);
  }
  assert.deepEqual(
    writes().map((w) => w.endpoint),
    ['git/trees', 'git/commits', 'git/refs', 'pulls'].map((p) => `${root}/${p}`),
  );
  const [next, change, ref, pr] = writes().map((w) => w.body);
  assert.deepEqual(next, {
    base_tree: tree,
    tree: [
      {
        path: '.github/workflows/ci.yml',
        type: 'blob',
        mode: '100755',
        content: input.updatedSource,
      },
    ],
  });
  assert.deepEqual(change.parents, [head]);
  assert.equal(change.tree, edited);
  assert.match(ref.ref, /^refs\/heads\/cheaper-ci\//);
  assert.deepEqual(ref, { ref: `refs/heads/${pr.head}`, sha: commit });
  assert.equal(pr.base, 'stable/next');
  assert.equal(pr.draft, true);
  assert.doesNotMatch(pr.body, /PRIVATE/);
  for (const change of input.changes) assert.ok(pr.body.includes(change));
});

test('rejects unsafe filenames, arbitrary edits and forged PR text before API access', async (t) => {
  const { calls } = githubMock(t);
  for (const edit of [
    { repo: 'org/..' },
    { workflow: '../ci.yml' },
    { workflow: 'ci.yml?ref=main' },
    { updatedSource: source },
    { updatedSource: input.updatedSource + 'other: value' },
    { changes: ['Injected body'] },
    { source: 'invalid: [' },
  ])
    await assert.rejects(openDraft({ ...input, ...edit }));
  assert.equal(calls.length, 0);
});

test('refuses stale workflow bytes before writes, including line ending changes', async (t) => {
  const { writes } = githubMock(t, (path) =>
    path.includes('/blobs/')
      ? { encoding: 'base64', content: Buffer.from(source.replaceAll('\n', '\r\n')).toString('base64') }
      : undefined,
  );
  await assert.rejects(openDraft(input), /changed since the audit/);
  assert.equal(writes().length, 0);
});

test('never follows a symlink when publishing a workflow', async (t) => {
  const { writes } = githubMock(t, (path) =>
    path.endsWith(dir)
      ? { tree: [{ path: workflow, type: 'blob', mode: '120000', sha: blob }] }
      : undefined,
  );
  await assert.rejects(openDraft(input), /verify/);
  assert.equal(writes().length, 0);
});

test('an existing proposal is never overwritten or republished', async (t) => {
  const { writes } = githubMock(t, (path) =>
    path.includes('matching-refs/') ? [{ ref: 'refs/' + path.split('matching-refs/')[1] }] : undefined,
  );
  await assert.rejects(openDraft(input), /cheaper-ci\/.*already exists/);
  assert.equal(writes().length, 0);
});

for (const [endpoint, count, hint] of [
  ['git/commits', 2, /No branch was created/],
  ['git/refs', 3, /Check for an existing branch/],
  ['pulls', 4, /cheaper-ci\/.*open one manually/],
]) {
  test(`safe recovery guidance on failure at ${endpoint}`, async (t) => {
    const { writes } = githubMock(t, (path) =>
      path === `${root}/${endpoint}` ? new Error('PRIVATE') : undefined,
    );
    await assert.rejects(openDraft(input), (error) => {
      assert.doesNotMatch(error.message, /PRIVATE/);
      assert.match(error.message, hint);
      return true;
    });
    assert.equal(writes().length, count);
  });
}
