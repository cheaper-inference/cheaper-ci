import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { validateSshHost, probeDocker, executeDocker, executeDockerWorker } from '../src/docker.js';

const sshHost = 'linux-box';
const jitConfig = 'ZmFrZS1qdXMtY29uZmln';
const secret = 'controller-private-value';

// Every launch is a local Node fixture. No Docker daemon, keys or network.
async function fixture(t, handlers = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cci-docker-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const snapshot = { path: join(root, 'snapshot') }, directory = join(root, 'work');
  await mkdir(snapshot.path);
  await mkdir(directory);
  await writeFile(join(snapshot.path, 'input'), 'test snapshot');
  const calls = [], logs = [];
  const launch = (_, args, options) => {
    const [flag, host, command] = args;
    assert.equal(flag, '-H');
    assert.equal(host, 'ssh://' + sshHost);
    const kind = command === 'exec'
      ? args.includes('/bin/bash') ? 'worker' : args.includes('node') ? 'job' : 'upload'
      : command;
    const wrapper = readFileSync(join(options.env.PATH, 'ssh'), 'utf8');
    calls.push({ kind, args, wrapper, options });
    const save = "require('node:fs').writeFileSync(" + JSON.stringify(join(root, kind)) + ", require('node:fs').readFileSync(0));";
    const scripts = {
      version: "console.log('linux/amd64')", run: '', upload: save, job: args.at(-1),
      worker: save + 'process.exit(3)', rm: '', ps: '', ...handlers,
    };
    assert.ok(Object.hasOwn(scripts, kind));
    return spawn(process.execPath, ['-e', scripts[kind]], options);
  };
  const job = { timeoutSeconds: 15, env: { EXPLICIT: 'provided' }, steps: [
    [process.execPath, '-e', "console.log(process.env.EXPLICIT,process.env.CI,process.argv[1]);console.error('captured');", 'literal; $(ignored)'],
    [process.execPath, '-e', 'process.exit(17)'],
    [process.execPath, '-e', "console.log('must not run')"],
  ] };
  const onLog = async (key, bytes) => logs.push([key, bytes.toString()]);
  return { opts: { launch, sshHost, job, snapshot, directory, onLog }, calls, logs, root };
}

test('restricts SSH inputs to a single hostname or alias', () => {
  for (const name of ['runner-1', 'linux.example.org', 'build_host', '192.168.1.2']) {
    assert.equal(validateSshHost(name), name);
  }
  for (const name of ['', undefined, '-oConfig', 'ssh://host', 'name@host', 'host:22', 'bad..host',
    'host\n', 'host arg', 'host;echo', '$(whoami)', 'foo?bar', 'host/path', 'a'.repeat(254)]) {
    assert.throws(() => validateSshHost(name));
  }
});

test('read-only probe requires Linux x64 and uses strict OpenSSH independent of controller environment', async t => {
  for (const key of ['GH_TOKEN', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'SSH_AUTH_SOCK']) {
    const original = process.env[key];
    if (key === 'SSH_AUTH_SOCK') delete process.env[key];
    else process.env[key] = secret;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const { opts, calls } = await fixture(t);
  assert.equal(await probeDocker(opts), true);
  assert.equal(calls.length, 1);
  const [{ wrapper, kind, options }] = calls;
  assert.equal(kind, 'version');
  assert.equal(options.shell, false);
  assert.match(wrapper, /\/usr\/bin\/ssh /);
  for (const arg of ['StrictHostKeyChecking=yes', 'BatchMode=yes', 'ForwardAgent=no', 'ControlPath=none']) {
    assert.ok(wrapper.includes(arg));
  }
  assert.equal(existsSync(options.cwd), false);
  assert.equal(options.env.PATH, options.env.DOCKER_CONFIG);
  assert.deepEqual(Object.keys(options.env).sort(), ['DOCKER_CONFIG', 'HOME', 'PATH']);
  assert.ok(!JSON.stringify(calls).includes(secret));
  for (const version of ["console.log('linux/arm64')", "console.log('windows/amd64')", 'process.exit(1)']) {
    const f = await fixture(t, { version });
    assert.equal(await probeDocker(f.opts), false);
    assert.deepEqual(f.calls.map(c => c.kind), ['version']);
  }
});

test('one disposable container gets the snapshot and literal argv, preserves logs and the first failed status', async t => {
  const { opts, calls, logs, root } = await fixture(t);
  assert.deepEqual(await executeDocker(opts), { code: 17 });
  assert.deepEqual(calls.map(c => c.kind), ['version', 'run', 'upload', 'job', 'rm']);
  const run = calls[1].args, name = run[run.indexOf('--name') + 1];
  assert.match(name, /^cheaper-ci-[a-f0-9-]+$/);
  for (const option of ['--rm', '--detach', '--cap-drop', 'no-new-privileges', 'linux/amd64']) assert.ok(run.includes(option));
  assert.deepEqual(run.slice(-3), ['/bin/sleep', 'node:22-bookworm', '15']);
  for (const call of calls.slice(2)) assert.ok(call.args.includes(name));
  assert.doesNotMatch(JSON.stringify(calls), /provided|literal;|must not run/);
  assert.equal(execFileSync('/usr/bin/tar', ['-xOzf', join(root, 'upload')], { encoding: 'utf8' }), 'test snapshot');
  assert.ok(logs.some(([key, value]) => key === 'stdout' && value === 'provided true literal; $(ignored)\n'));
  assert.ok(logs.some(([key, value]) => key === 'stderr' && value === 'captured\n'));
  assert.doesNotMatch(JSON.stringify(logs), /must not run/);
  assert.deepEqual(await readdir(opts.directory), []);
});

test('JIT registration reaches only stdin and never appears in arguments, environment or logs', async t => {
  const { opts, calls, logs, root } = await fixture(t);
  assert.deepEqual(await executeDockerWorker({ ...opts, jitConfig, timeoutSeconds: 60 }), { code: 3 });
  assert.deepEqual(calls.map(c => c.kind), ['version', 'run', 'worker', 'rm']);
  assert.ok(calls[1].args.includes('ghcr.io/actions/actions-runner:2.339.1'));
  assert.deepEqual(calls[2].options.stdio, ['pipe', 'ignore', 'ignore']);
  assert.ok(!JSON.stringify(calls).includes(jitConfig));
  assert.deepEqual(logs, []);
  assert.equal(await readFile(join(root, 'worker'), 'utf8'), jitConfig + '\n');
});

test('timeouts and cancellation always attempt independent removal, with no retries', async t => {
  const first = await fixture(t, { worker: 'setTimeout(()=>{},10000)' });
  const timeout = await executeDockerWorker({ ...first.opts, jitConfig, timeoutSeconds: 1 });
  assert.deepEqual(timeout, { code: 124, timedOut: true });
  assert.equal(first.calls.at(-1).kind, 'rm');
  const f = await fixture(t, { job: "console.log('started');setTimeout(()=>{},10000)" });
  const controller = new AbortController();
  const result = await executeDocker({ ...f.opts, signal: controller.signal, onLog: () => controller.abort() });
  assert.deepEqual(result, { code: 130 });
  assert.deepEqual(f.calls.map(c => c.kind), ['version', 'run', 'upload', 'job', 'rm']);
  const early = await fixture(t);
  assert.deepEqual(await executeDocker({ ...early.opts, signal: AbortSignal.abort() }), { code: 130 });
  assert.equal(early.calls.length, 0);
});

test('transport errors are sanitized, cleanup errors are explicit and missing containers are tolerated', async t => {
  const f = await fixture(t, { upload: "console.error('" + secret + "');process.exit(1)" });
  await assert.rejects(executeDocker(f.opts), error => {
    assert.ok(error.publicMessage);
    assert.ok(!String(error.stack).includes(secret));
    return true;
  });
  assert.equal(f.calls.at(-1).kind, 'rm');
  assert.deepEqual(await readdir(f.opts.directory), []);
  const pending = await fixture(t, { rm: 'process.exit(1)', ps: "console.log('still-running')" });
  await assert.rejects(executeDocker(pending.opts), /confirm Docker cleanup/);
  const expired = await fixture(t, { rm: 'process.exit(1)' });
  assert.deepEqual(await executeDocker(expired.opts), { code: 17 });
});

test('invalid inputs fail locally before transferring data', async t => {
  const { opts, calls } = await fixture(t);
  await assert.rejects(executeDockerWorker({ ...opts, jitConfig: 'broken\nvalue', timeoutSeconds: 60 }), /JIT/);
  await assert.rejects(executeDocker({ ...opts, sshHost: '-V' }), /SSH/);
  await assert.rejects(executeDocker({ ...opts, job: { ...opts.job, env: { GH_TOKEN: secret } } }), /environment/);
  assert.equal(calls.length, 0);
});
