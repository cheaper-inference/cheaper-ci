import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'yaml';
import { createDaemon } from '../src/daemon.js';
import { renderWorkflow } from '../src/init.js';
import { receipt } from '../src/receipt.js';
import { route } from '../src/route.js';

const supported = ['linux', 'darwin'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch);

async function until(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

test(
  'private push goes from hosted route through one real worker process to verified receipt and cleanup',
  { skip: !supported, timeout: 15000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'cheaper-ci-lifecycle-'));
    const distribution = join(root, 'template');
    const directory = join(root, 'workers');
    let daemon;
    t.after(async () => {
      try {
        await daemon?.shutdown();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    // A local stand-in for GitHub's executable. Only signal readiness once it
    // received the JIT configuration privately. Hold the job until dispatched.
    const config = 'b2ZmbGluZS10ZXN0';
    await mkdir(join(distribution, 'bin'), { recursive: true });
    await writeFile(
      join(distribution, 'run.sh'),
      '#!/bin/sh\nset -eu\ntest "$#" -eq 0\nexec ./bin/Runner.Listener\n',
      { mode: 0o700 },
    );
    await writeFile(
      join(distribution, 'bin/Runner.Listener'),
      `#!/bin/sh
set -eu
test "$ACTIONS_RUNNER_INPUT_JITCONFIG" = "${config}"
unset ACTIONS_RUNNER_INPUT_JITCONFIG
touch "$HOME/online"
while ! test -f "$HOME/assigned"; do sleep 0.05; done
mkdir _work
echo completed > _work/result
`,
      { mode: 0o700 },
    );

    const pool = process.platform + '-' + process.arch;
    const { jobs } = parse(renderWorkflow({ pool }));
    const repo = 'example/private';
    const repository = { full_name: repo, private: true, default_branch: 'main' };
    const run = {
      id: 501,
      run_attempt: 1,
      status: 'in_progress',
      event: 'push',
      head_branch: 'main',
      repository,
      head_repository: repository,
      actor: { login: 'owner' },
    };
    const job = {
      id: 201,
      name: jobs.route.name,
      status: 'in_progress',
      run_id: run.id,
      run_attempt: 1,
      labels: [jobs.route['runs-on']],
      runner_name: 'GitHub Actions 1',
      runner_id: 41,
    };
    const history = [job];
    const options = { repo, pool, runId: run.id, attempt: 1, key: 'test' };
    const input = {
      ...options,
      event: run.event,
      ref: 'refs/heads/main',
      defaultBranch: 'main',
      isPrivate: true,
      actor: 'owner',
      headRepo: repo,
      waitSeconds: 20,
    };
    const name = 'cci-501-1-' + pool + '-test';
    const api = '/repos/' + repo + '/actions';
    const writes = [],
      events = [];
    let runner, home;
    async function request(method, path, body) {
      if (method === 'GET') {
        if (path === '/repos/' + repo) return repository;
        if (path === api + '/workflows/cheaper-ci.yml/runs?status=in_progress&per_page=100') {
          return { workflow_runs: run.status === 'in_progress' ? [run] : [] };
        }
        if (path.startsWith(api + '/runs/501/attempts/1/jobs?'))
          return { jobs: history, total_count: history.length };
        if (path === api + '/runners?name=' + name + '&per_page=100')
          return { runners: runner ? [runner] : [] };
        if (path === api + '/runners/42' && runner) return runner;
      }
      if (method === 'POST' && path === api + '/runners/generate-jitconfig') {
        writes.push({ method, path, body });
        runner = {
          id: 42,
          name: body.name,
          labels: body.labels.map((name) => ({ name })),
          status: 'offline',
          busy: false,
        };
        return { runner, encoded_jit_config: config };
      }
      if (method === 'DELETE' && path === api + '/runners/42') {
        writes.push({ method, path });
        runner = undefined;
        return;
      }
      assert.fail('Unexpected mock API call ' + method + ' ' + path);
    }

    let now = Date.parse('2026-12-20T12:00:00Z');
    daemon = createDaemon({
      repo,
      pool,
      directory,
      distribution,
      request,
      now: () => now,
      log: (event) => events.push(event),
      probe: async () => ({
        os: process.platform,
        arch: process.arch,
        cpus: 8,
        load: 0,
        idleSeconds: 1800,
        totalMemoryMb: 16384,
        freeMemoryMb: 12000,
        freeDiskMb: 50000,
      }),
    });

    // Simulate the hosted router polling as the controller discovers its job.
    const selection = await route(input, {
      request,
      now: () => now,
      wait: async (ms) => {
        now += ms;
        assert.equal((await daemon.tick()).started, 1);
        assert.equal(daemon.activeCount(), 1);
        const [workspace] = await readdir(directory);
        home = join(directory, workspace, 'home');
        await until(
          () => existsSync(join(home, 'online')) || !daemon.activeCount(),
          'Worker did not become ready.',
        );
        assert.ok(runner, 'Worker exited before signaling readiness.');
        runner.status = 'online';
        assert.equal((await daemon.tick()).started, 0, 'A second poll must not duplicate the reservation.');
      },
    });
    assert.equal(selection.local, true);
    assert.equal(selection.reason, 'local-ready');
    assert.match(selection.runner, new RegExp('^' + name + '-[a-f0-9]{16}$'));
    assert.deepEqual(writes, [
      {
        method: 'POST',
        path: api + '/runners/generate-jitconfig',
        body: { name, runner_group_id: 1, labels: [selection.runner], work_folder: '_work' },
      },
    ]);

    job.status = 'completed';
    job.conclusion = 'success';
    runner.busy = true;
    const downstream = {
      id: 202,
      run_id: run.id,
      run_attempt: 1,
      name: jobs.test.name,
      status: 'in_progress',
      runner_id: runner.id,
      runner_name: runner.name,
      labels: [selection.runner],
      started_at: new Date(now).toISOString(),
    };
    history.push(downstream);
    assert.equal((await receipt({ ...options, request })).verified, false);
    now += 200_000;
    await daemon.tick();
    assert.equal(daemon.activeCount(), 1, 'A long-running busy worker must survive the idle check.');

    await writeFile(join(home, 'assigned'), selection.runner);
    await until(() => daemon.activeCount() === 0, 'Worker registration did not retire.');
    assert.ok(events.some((e) => e.event === 'retired' && e.reason === 'runner-exited'));
    assert.equal(runner, undefined);
    assert.deepEqual(writes[1], { method: 'DELETE', path: api + '/runners/42' });
    assert.deepEqual(await readdir(directory), []);
    assert.deepEqual((await readdir(distribution)).sort(), ['bin', 'run.sh']);

    run.status = 'completed';
    Object.assign(downstream, {
      status: 'completed',
      conclusion: 'success',
      completed_at: new Date(now).toISOString(),
    });
    const result = await receipt({ ...options, request });
    assert.equal(result.verified, true);
    assert.equal(result.route, 'local');
    assert.equal(result.label, selection.runner);
    assert.equal(result.seconds, 200);
    assert.equal((await route({ ...input, waitSeconds: 0 }, { request })).reason, 'no-ready-runner');
    await daemon.shutdown();
    assert.equal(writes.length, 2);
    assert.ok(!JSON.stringify({ writes, events, result }).includes(config));
  },
);
