import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { githubRequest, repository, workflowFile } from '../src/runner-api.js';
import { hostPool, runHost } from '../src/runner-cli.js';

const supported = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'].includes(hostPool);
const local = supported ? test : test.skip;
const nonRoot = supported && process.getuid() !== 0 ? test : test.skip;
const repo = 'example/project';
const token = 'synthetic-admin-secret';
const start = { repo, start: true, 'trust-private': true };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cheaper-ci-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.CHEAPER_CI_TOKEN;
  delete process.env.CHEAPER_CI_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.CHEAPER_CI_TOKEN;
    else process.env.CHEAPER_CI_TOKEN = previous;
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unplanned request');
  });
  const state = join(root, 'private state');
  return { root, state, marker: join(state, 'PAUSE'), fetch };
}

local('dry run and invalid combinations leave the host untouched', async (t) => {
  const { root, state, fetch } = await fixture(t);
  const dry = await runHost({ state, slots: '0' });
  assert.equal(dry.pool, hostPool);
  assert.equal(dry.directory, state);
  assert.equal(dry.paused, false);
  assert.equal(dry.capacity.available, 0);
  await assert.rejects(runHost({ state, slots: '-1' }), /maxSlots/);
  await assert.rejects(runHost({ state, pause: true, install: true }), /just one/);
  await assert.rejects(runHost({ state, resume: true, start: true }), /just one/);
  assert.deepEqual(await readdir(root), []);
  assert.equal(fetch.mock.callCount(), 0);
});

local('pause and resume are idempotent and only manage their private marker', async (t) => {
  const { state, marker, fetch } = await fixture(t);
  for (let i = 0; i < 2; i++) assert.equal((await runHost({ state, pause: true })).paused, true);
  assert.equal((await stat(state)).mode & 0o777, 0o700);
  assert.equal((await stat(marker)).mode & 0o777, 0o600);
  assert.equal((await runHost({ state })).paused, true);
  await writeFile(join(state, 'unrelated'), 'keep');
  for (let i = 0; i < 2; i++) assert.equal((await runHost({ state, resume: true })).paused, false);
  assert.equal((await runHost({ state })).paused, false);
  assert.deepEqual(await readdir(state), ['unrelated']);
  assert.equal(fetch.mock.callCount(), 0);
});

local('state permissions and symlinks cannot redirect pause or resume writes', async (t) => {
  const { root, state, marker, fetch } = await fixture(t);
  await mkdir(state, { mode: 0o700 });
  await chmod(state, 0o755);
  await assert.rejects(runHost({ state, pause: true }), /private state/);
  await chmod(state, 0o700);
  const link = join(root, 'link');
  await symlink(state, link);
  await assert.rejects(runHost({ state: link, pause: true }), /private state/);
  const other = join(root, 'other');
  await writeFile(other, 'preserve');
  await symlink(other, marker);
  await assert.rejects(runHost({ state, resume: true }), /pause marker/);
  assert.equal(await readFile(other, 'utf8'), 'preserve');
  assert.equal(fetch.mock.callCount(), 0);
});

local('start requires explicit trust and refuses root before creating any state', async (t) => {
  const { state, root, fetch } = await fixture(t);
  await assert.rejects(runHost({ state, repo, start: true }), /trust-private/);
  t.mock.method(process, 'getuid', () => 0);
  await assert.rejects(runHost({ ...start, state }), /non-root/);
  assert.deepEqual(await readdir(root), []);
  assert.equal(fetch.mock.callCount(), 0);
});

nonRoot('invalid start options and missing admin credentials never contact GitHub', async (t) => {
  const { state, fetch } = await fixture(t);
  await assert.rejects(runHost({ ...start, state, repo: 'bad' }), /OWNER/);
  await assert.rejects(runHost({ ...start, state, workflow: '../deploy.yml' }), /workflow filename/);
  await assert.rejects(runHost({ ...start, state }), /CHEAPER_CI_TOKEN/);
  process.env.CHEAPER_CI_TOKEN = token;
  await assert.rejects(runHost({ ...start, state, group: '0' }), /runner group/);
  assert.equal(fetch.mock.callCount(), 0);
});

nonRoot(
  'public repositories and disabled workflows stop before installation or daemon startup',
  async (t) => {
    const { state, fetch } = await fixture(t);
    const seen = [];
    let isPrivate = false;
    fetch.mock.mockImplementation(async (url, init) => {
      seen.push({ url, method: init.method, env: process.env.CHEAPER_CI_TOKEN });
      if (url.endsWith('/' + repo))
        return Response.json({ private: isPrivate, full_name: repo, default_branch: 'main' });
      return Response.json({ state: 'disabled_manually', path: '.github/workflows/cheaper-ci.yml' });
    });
    process.env.CHEAPER_CI_TOKEN = token;
    await assert.rejects(runHost({ ...start, state }), /private repository/);
    isPrivate = true;
    process.env.CHEAPER_CI_TOKEN = token;
    await assert.rejects(runHost({ ...start, state }), /enabled/);
    const url = 'https://api.github.com/repos/' + repo;
    assert.deepEqual(
      seen.map((item) => item.url),
      [url, url, url + '/actions/workflows/cheaper-ci.yml'],
    );
    assert.ok(seen.every((item) => item.method === 'GET' && item.env === undefined));
    assert.deepEqual(await readdir(state), []);
  },
);

test('GitHub client limits repository paths, methods, credentials and redirects', async () => {
  assert.equal(repository(repo), repo);
  assert.equal(workflowFile('ci.runner.yaml'), 'ci.runner.yaml');
  for (const value of ['owner/..', 'owner/repo/cache', '/repo', 'org/repo?foo', 'https://example.org']) {
    assert.throws(() => repository(value));
  }
  for (const value of ['../ci.yml', 'foo/bar.yml', 'ci.json', 'ci.yml\n'])
    assert.throws(() => workflowFile(value));
  for (const value of ['', 'a b', 'x\ny', undefined]) assert.throws(() => githubRequest(value), /token/);
  const sent = [];
  const request = githubRequest(token, {
    fetchImpl: async (url, init) => {
      sent.push({ url, init });
      return init.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ ok: true });
    },
  });
  const path = '/repos/example/project/actions/runners';
  for (const [method, endpoint] of [
    ['PATCH', path],
    ['GET', 'https://example.org'],
    ['GET', path + '/../x'],
  ]) {
    await assert.rejects(request(method, endpoint), /endpoint/);
  }
  assert.equal(sent.length, 0);
  assert.deepEqual(await request('POST', path + '/generate-jitconfig', { name: 'fixture' }), { ok: true });
  assert.equal(await request('DELETE', path + '/17'), undefined);
  assert.equal(sent[0].url, 'https://api.github.com' + path + '/generate-jitconfig');
  assert.equal(sent[0].init.body, '{"name":"fixture"}');
  assert.equal(sent[0].init.headers.Authorization, 'Bearer ' + token);
  assert.ok(sent.every(({ url, init }) => !url.includes(token) && init.redirect === 'error'));
});

test('GitHub failures expose bounded retry metadata without tokens or server bodies', async () => {
  const path = '/repos/example/project';
  for (const [fetchImpl, status, retry] of [
    [
      async () => {
        throw new Error(token);
      },
    ],
    [async () => new Response(token, { status: 200 })],
    [async () => new Response(token, { status: 429, headers: { 'retry-after': '17' } }), 429, 17],
    [async () => new Response(token, { status: 403, headers: { 'retry-after': '9999999' } }), 403],
  ]) {
    await assert.rejects(githubRequest(token, { fetchImpl })('GET', path), (error) => {
      assert.equal(error.status, status);
      assert.equal(error.retryAfter, retry);
      assert.doesNotMatch(error.stack + JSON.stringify(error), /synthetic-admin-secret/);
      return true;
    });
  }
});

test('per-call timeout can shorten the GitHub client deadline but never extend it', async (t) => {
  const limits = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    limits.push(ms);
    return new AbortController().signal;
  });
  const request = githubRequest(token, { timeout: 5000, fetchImpl: async () => Response.json({}) });
  for (const limit of [undefined, 2500, 20000])
    await request('GET', '/repos/example/project', undefined, limit);
  assert.deepEqual(limits, [5000, 2500, 5000]);
});

local('read-only preflight distinguishes an active workflow from missing runner permissions', async (t) => {
  const { root, state, fetch } = await fixture(t);
  process.env.CHEAPER_CI_TOKEN = token;
  const methods = [];
  let visible = false;
  fetch.mock.mockImplementation(async (url, init) => {
    methods.push(init.method);
    if (url.endsWith('/' + repo))
      return Response.json({ full_name: repo, private: true, default_branch: 'main' });
    if (url.includes('/workflows/'))
      return Response.json({ state: 'active', path: '.github/workflows/cheaper-ci.yml' });
    if (visible) return Response.json({ runners: [] });
    return new Response('sensitive body', { status: 404 });
  });
  const status = await runHost({ repo, state, check: true });
  assert.equal(status.readChecksPassed, false);
  assert.equal(status.checks[1].pass, true);
  assert.equal(status.checks[2].httpStatus, 404);
  assert.doesNotMatch(JSON.stringify(status), /synthetic-admin-secret|sensitive body/);
  visible = true;
  assert.equal((await runHost({ repo, state, check: true })).readChecksPassed, true);
  assert.deepEqual(methods, new Array(6).fill('GET'));
  assert.deepEqual(await readdir(root), []);
});
