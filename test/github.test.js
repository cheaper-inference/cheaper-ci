import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import test from 'node:test';
import { fetchHistory, getWorkflow } from '../src/github.js';

const input = { repo: 'org/sample', workflow: 'ci.yml' };
const actions = 'repos/org/sample/actions';
const list = `${actions}/workflows/ci.yml/runs?event=pull_request&status=completed`;
const times = { started_at: '2026-12-01T12:00:00Z', completed_at: '2026-12-01T12:00:40Z' };
const run = (id, conclusion = 'success') => ({
  id,
  run_attempt: 1,
  conclusion,
  created_at: times.started_at,
  updated_at: times.completed_at,
  head_branch: 'feature',
  head_repository: { full_name: input.repo },
  pull_requests: [{ number: id }],
  html_url: `https://github.com/org/sample/actions/runs/${id}`,
});
const job = { name: 'Plan', ...times, conclusion: 'success', labels: ['ubuntu-latest'], steps: [] };

// Mock at the process boundary so requests exercise argument construction and error handling.
function mockGh(t, respond) {
  const calls = [];
  let active = 0;
  let peak = 0;
  t.mock.method(childProcess, 'execFile', (command, args, options, done) => {
    assert.equal(command, 'gh');
    assert.deepEqual(args.slice(0, 3), ['api', '--method', 'GET']);
    assert.ok(!options.shell);
    calls.push(args);
    peak = Math.max(peak, ++active);
    const value = respond(args.at(-1));
    setImmediate(() => {
      active--;
      if (value instanceof Error) return done(value, 'PRIVATE', value.message);
      done(null, typeof value === 'string' ? value : JSON.stringify(value), '');
    });
  });
  return { calls, peak: () => peak };
}

test('reads raw workflow YAML from the default branch', async (t) => {
  const yaml = 'name: CI\non: pull_request\n';
  const { calls } = mockGh(t, () => yaml);
  assert.equal(await getWorkflow(input), yaml);
  assert.deepEqual(calls[0].slice(3), [
    '-H',
    'Accept: application/vnd.github.raw+json',
    'repos/org/sample/contents/.github/workflows/ci.yml',
  ]);
});

test('keeps failed and cancelled runs, excludes reruns, and omits metadata outside the report', async (t) => {
  const step = { ...times, name: 'Test', conclusion: 'failure' };
  const { calls } = mockGh(t, (path) => {
    if (path.startsWith(list))
      return {
        workflow_runs: [
          { ...run(5, 'failure'), actor: { email: 'PRIVATE' } },
          { ...run(4), run_attempt: 2 },
          run(3, 'cancelled'),
        ],
      };
    if (path.includes('/5/'))
      return { jobs: [{ ...job, id: 55, runner_name: 'PRIVATE', steps: [{ ...step, number: 1 }] }] };
    return { jobs: [] };
  });
  const progress = [];
  const history = await fetchHistory({ ...input, onProgress: (message) => progress.push(message) });
  assert.equal(history.repo, input.repo);
  assert.equal(history.workflow, input.workflow);
  assert.deepEqual(history.runs, [
    { ...run(5, 'failure'), jobs: [{ ...job, steps: [step] }] },
    { ...run(3, 'cancelled'), jobs: [] },
  ]);
  assert.match(history.warnings[0], /Excluded 1/);
  assert.ok(progress.length >= 2 && progress.every((msg) => typeof msg === 'string'));
  assert.deepEqual(
    calls.map((args) => args.at(-1)),
    [
      `${list}&per_page=50&page=1`,
      `${actions}/runs/5/attempts/1/jobs?per_page=100&page=1`,
      `${actions}/runs/3/attempts/1/jobs?per_page=100&page=1`,
    ],
  );
});

test('paginates both runs and jobs, bounds concurrency, and respects the requested limit', async (t) => {
  const { peak, calls } = mockGh(t, (path) => {
    const page = Number(new URL(path, 'https://api.github.com/').searchParams.get('page'));
    if (path.startsWith(list))
      return {
        total_count: 120,
        workflow_runs: Array.from({ length: page === 1 ? 100 : 20 }, (_, i) =>
          run(i + 1 + (page - 1) * 100),
        ),
      };
    if (path.includes('/runs/1/')) return { total_count: 101, jobs: Array(page === 1 ? 100 : 1).fill(job) };
    return { jobs: [] };
  });
  const { runs } = await fetchHistory({ ...input, limit: 101 });
  assert.equal(runs.length, 101);
  assert.equal(runs.at(-1).id, 101);
  assert.equal(runs[0].jobs.length, 101);
  assert.equal(peak(), 4);
  assert.equal(calls.length, 104);
});

test('reads only exact plan job logs and stores only safe uncategorized paths', async (t) => {
  const line = (file) =>
    `2026-01-01T00:00:01.1234567Z Full suite: ${file} belongs to no category and the import graph cannot follow it. Check the test map.`;
  const logs = [
    `PRIVATE\r\n${line('examples/widget/.gitignore')}\r\nPRIVATE`,
    'Full suite: src/index.ts matches fullRun.',
    line('../PRIVATE'),
    line('/PRIVATE'),
    line('a/PRIVATE?key=secret'),
    new Error('HTTP 404 PRIVATE'),
  ];
  const { calls } = mockGh(t, (path) => {
    if (path.startsWith(list)) return { workflow_runs: logs.map((_, i) => run(i + 1)) };
    if (path.endsWith('/logs')) return logs[Number(path.split('/').at(-2)) - 1];
    const id = Number(path.match(/runs\/(\d+)\//)[1]);
    return {
      jobs: [
        { ...job, id: 123, name: 'Plan other' },
        { ...job, id },
      ],
    };
  });
  const result = await fetchHistory({ ...input, planJob: 'Plan' });
  assert.deepEqual(
    result.runs.flatMap((r) => r.fallback ?? []),
    ['examples/widget/.gitignore'],
  );
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.match(result.warnings[0], /plan job log for 1 run/);
  assert.deepEqual(
    calls.map((args) => args.at(-1)).filter((path) => path.endsWith('/logs')),
    logs.map((_, i) => `${actions}/jobs/${i + 1}/logs`),
  );
});

test('never guesses which log to read if a plan job is absent, skipped or ambiguous', async (t) => {
  const { calls } = mockGh(t, (path) => {
    if (path.startsWith(list)) return { workflow_runs: [run(1), run(2), run(3)] };
    if (path.includes('/1/')) return { jobs: [] };
    if (path.includes('/2/')) return { jobs: [{ ...job, id: 2, conclusion: 'skipped' }] };
    return {
      jobs: [
        { ...job, id: 3 },
        { ...job, id: 4 },
      ],
    };
  });
  const result = await fetchHistory({ ...input, planJob: 'Plan' });
  assert.equal(calls.length, 4);
  assert.match(result.warnings[0], /3 runs/);
});

test('rejects unsafe inputs before running gh', async (t) => {
  const { calls } = mockGh(t, () => ({}));
  for (const params of [
    { repo: 'org/..' },
    { repo: 'org/a?foo' },
    { workflow: '../ci.yml' },
    { workflow: 'a;bogus.yml' },
    { limit: 0 },
    { limit: 201 },
    { limit: 1.5 },
    { limit: '10' },
    { planJob: ' ' },
  ]) {
    await assert.rejects(fetchHistory({ ...input, ...params }));
  }
  await assert.rejects(getWorkflow({ ...input, repo: 'org/../file' }));
  assert.equal(calls.length, 0);
});

test('gives actionable errors without echoing raw response bodies or stderr', async (t) => {
  const responses = [
    Object.assign(new Error('PRIVATE'), { code: 'ENOENT' }),
    new Error('PRIVATE HTTP 401'),
    new Error('PRIVATE HTTP 429'),
    new Error('PRIVATE HTTP 404'),
    'PRIVATE',
  ];
  mockGh(t, () => responses.shift());
  for (const pattern of [/Install/, /gh auth login/, /Rate limited/, /permissions/, /JSON/]) {
    await assert.rejects(fetchHistory(input), (error) => {
      assert.match(error.message, pattern);
      assert.doesNotMatch(error.message, /PRIVATE/);
      return true;
    });
  }
});

test('checks the registered runner, not just its labels, without retaining machine names', async (t) => {
  mockGh(t, (path) =>
    path.startsWith(list)
      ? { workflow_runs: [run(1)] }
      : {
          jobs: [
            { ...job, runner_name: 'personal-01' },
            { ...job, labels: ['personal-01'], runner_name: 'other-02' },
            { ...job, runner_name: 'personal-01', conclusion: 'skipped' },
            job,
          ],
        },
  );
  const results = await fetchHistory({ ...input, expectRunner: 'personal-01' });
  assert.deepEqual(results.dispatch, { matchingJobs: 1, identifiedJobs: 2, unknownJobs: 1 });
  assert.doesNotMatch(JSON.stringify(results), /other-02/);
});

test('teams can emit a standalone marker in their own selection job', async (t) => {
  mockGh(t, (path) =>
    path.startsWith(list)
      ? { workflow_runs: [run(1)] }
      : path.endsWith('/logs')
        ? '2026-01-01T18:42:33.891020Z CHEAPER_CI_UNMAPPED=assets/a.svg\r\n'
        : { jobs: [{ ...job, id: 33 }] },
  );
  const result = await fetchHistory({ ...input, planJob: 'Plan' });
  assert.equal(result.runs[0].fallback, 'assets/a.svg');
});
