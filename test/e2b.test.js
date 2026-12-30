import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeE2B, requireE2BCredentials, validateTemplate } from '../src/e2b.js';

const canary = 'controller-only-credential';
const providerFailure = (name = 'Error') => Object.assign(new Error(canary), { name, publicMessage: canary });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cheaper-ci-e2b-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'snapshot with spaces');
  const directory = join(root, 'archives');
  await mkdir(path);
  await mkdir(directory);
  await writeFile(join(path, 'hello.txt'), 'contents in the snapshot');
  const job = {
    timeoutSeconds: 60,
    steps: [['true'], ['node', '--version']],
    env: { COLOR: 'blue' },
  };
  return { snapshot: { path }, directory, job, template: 'ci-node' };
}

// Model Sandbox.create, command exit errors, streaming writes and kill's
// boolean return. Tests never import the optional SDK or allocate a sandbox.
function mockE2B(hooks = {}) {
  const calls = [];
  const record = async (stage, ...args) => {
    calls.push([stage, ...args]);
    return hooks[stage]?.(...args);
  };
  async function connect(template, options) {
    await record('create', template, options);
    return {
      commands: {
        async run(cmd, opts) {
          const stage = opts.cwd ? 'step' : cmd.includes('tar -xzf') ? 'unpack' : 'check';
          const code = await record(stage, cmd, opts);
          if (code) throw Object.assign(providerFailure('CommandExitError'), { exitCode: code });
          return { exitCode: 0, stdout: undefined, stderr: undefined };
        },
      },
      files: {
        async write(path, stream, opts) {
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          await record('upload', path, opts, Buffer.concat(chunks));
        },
      },
      async kill(options) {
        return (await record('kill', options)) ?? true;
      },
    };
  }
  return { connect, calls, events: () => calls.map(([name]) => name) };
}

function stubKey(t, value) {
  const original = process.env.E2B_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.E2B_API_KEY;
    else process.env.E2B_API_KEY = original;
  });
  process.env.E2B_API_KEY = value;
}

test('checks slug and credential locally, without reflecting inputs', (t) => {
  for (const name of ['ci-node', 'test_2', 'a'.repeat(63)]) assert.equal(validateTemplate(name), name);
  for (const name of [
    null,
    undefined,
    [],
    '',
    'a'.repeat(64),
    '-test',
    '../test',
    'a/b',
    'a b',
    'http://test',
    'a:tag',
    'x\n',
    '$(date)',
  ]) {
    assert.throws(() => validateTemplate(name), /template slug/);
  }
  stubKey(t, '  ');
  assert.throws(() => requireE2BCredentials(), /E2B_API_KEY/);
  process.env.E2B_API_KEY = canary;
  assert.doesNotThrow(() => requireE2BCredentials());
});

test('streams a real tar archive, preserves literal argv and awaits text output without forwarding the controller environment', async (t) => {
  stubKey(t, canary);
  const args = await fixture(t);
  const literal = ['foo bar', 'a"b', "x'y", '$(echo expansion)', '; echo wrong', '\n', '$PATH', '--x', ''];
  args.job.steps[1] = [
    process.execPath,
    '-e',
    'console.log(JSON.stringify(process.argv.slice(1)))',
    '--',
    ...literal,
  ];
  const log = [];
  const onLog = async (kind, data) => {
    await new Promise((resolve) => setImmediate(resolve));
    log.push([kind, data]);
  };
  const sdk = mockE2B({
    async step(cmd, options) {
      // Reproduce the pinned SDK's exact shell argv behavior with these two
      // local test commands only. Never execute a real plan in the mock.
      const [program, ...prefix] = options.shell;
      const stdout = execFileSync(program, [...prefix, cmd], {
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
      });
      if (stdout) {
        await options.onStdout(stdout);
        await options.onStderr('warning');
      }
    },
  });
  assert.deepEqual(await executeE2B({ ...args, connect: sdk.connect, onLog }), { code: 0 });
  assert.deepEqual(sdk.events(), ['create', 'check', 'upload', 'unpack', 'step', 'step', 'kill']);
  const [, template, options] = sdk.calls[0];
  assert.equal(template, args.template);
  assert.match(options.idempotencyKey, /^[a-f0-9-]{36}$/);
  assert.equal(options.timeoutMs, 60000);
  assert.equal(options.debug, false);
  assert.deepEqual(options.lifecycle, { onTimeout: 'kill', autoResume: false });
  assert.deepEqual(options.network, { allowPublicTraffic: false });
  const [, path, upload, archive] = sdk.calls[2];
  assert.equal(path, '/tmp/cheaper-ci-snapshot.tgz');
  assert.equal(upload.useOctetStream, true);
  assert.ok(upload.signal instanceof AbortSignal);
  assert.ok(upload.requestTimeoutMs > 0 && upload.requestTimeoutMs <= options.timeoutMs);
  const content = execFileSync('/usr/bin/tar', ['-xOzf', '-'], { input: archive, encoding: 'utf8' });
  assert.equal(content, 'contents in the snapshot');
  assert.ok(!JSON.stringify(sdk.calls).includes(canary));
  for (const [, , opts] of sdk.calls.slice(4, 6)) {
    assert.equal(opts.cwd, '/tmp/cheaper-ci-job');
    assert.deepEqual(opts.envs, { COLOR: 'blue', CI: 'true' });
    assert.equal(opts.retainOutput, false);
    assert.equal(opts.signal, upload.signal);
    assert.ok(opts.timeoutMs > 0 && opts.timeoutMs <= options.timeoutMs);
  }
  assert.deepEqual(log, [
    ['stdout', Buffer.from(JSON.stringify(literal) + '\n')],
    ['stderr', Buffer.from('warning')],
  ]);
  assert.deepEqual(sdk.calls.at(-1), ['kill', { requestTimeoutMs: 10000 }]);
  assert.deepEqual(await readdir(args.directory), []);
});

test('rejects invalid input and a failed pack before allocation', async (t) => {
  const args = await fixture(t);
  const sdk = mockE2B();
  for (const changes of [
    { template: undefined },
    { job: { ...args.job, timeoutSeconds: 0 } },
    { snapshot: { path: join(args.directory, 'missing') } },
  ]) {
    await assert.rejects(executeE2B({ ...args, ...changes, connect: sdk.connect }));
  }
  assert.deepEqual(sdk.calls, []);
  assert.deepEqual(await readdir(args.directory), []);
});

test('a mismatched template fails before any project files are sent', async (t) => {
  const args = await fixture(t);
  const sdk = mockE2B({ check: () => 1 });
  await assert.rejects(executeE2B({ ...args, connect: sdk.connect }), /Node.js 22/);
  assert.deepEqual(sdk.events(), ['create', 'check', 'kill']);
  assert.deepEqual(await readdir(args.directory), []);
});

test('preserves command failure, skips subsequent steps and accepts an already absent sandbox', async (t) => {
  const args = await fixture(t);
  const sdk = mockE2B({ step: () => 17, kill: () => false });
  assert.deepEqual(await executeE2B({ ...args, connect: sdk.connect }), { code: 17 });
  assert.deepEqual(sdk.events(), ['create', 'check', 'upload', 'unpack', 'step', 'kill']);
  assert.deepEqual(await readdir(args.directory), []);
});

test('does not leak provider diagnostics, including on unconfirmed teardown', async (t) => {
  const args = await fixture(t);
  for (const stage of ['create', 'check', 'upload', 'unpack', 'step', 'kill']) {
    const sdk = mockE2B({
      [stage]() {
        throw providerFailure();
      },
    });
    await assert.rejects(executeE2B({ ...args, connect: sdk.connect }), (error) => {
      assert.ok(error.publicMessage);
      assert.equal(error.stack.includes(canary), false);
      assert.equal(error.publicMessage.includes(canary), false);
      if (stage === 'kill') assert.match(error.publicMessage, /teardown/);
      return true;
    });
    assert.equal(sdk.events().filter((event) => event === 'kill').length, stage === 'create' ? 0 : 1);
    assert.deepEqual(await readdir(args.directory), []);
  }
});

test('distinguishes a provider timeout from a command exit and tears down', async (t) => {
  const args = await fixture(t);
  const sdk = mockE2B({
    step() {
      throw providerFailure('TimeoutError');
    },
  });
  assert.deepEqual(await executeE2B({ ...args, connect: sdk.connect }), { code: 124, timedOut: true });
  assert.equal(sdk.events().at(-1), 'kill');
  assert.deepEqual(await readdir(args.directory), []);
});

test('cancellation before create, during allocation, upload or execution always releases acquired resources once', async (t) => {
  const args = await fixture(t);
  for (const stage of ['before', 'create', 'upload', 'step']) {
    const controller = new AbortController();
    const sdk = mockE2B({
      [stage]() {
        controller.abort(providerFailure());
      },
    });
    if (stage === 'before') controller.abort();
    const result = await executeE2B({ ...args, connect: sdk.connect, signal: controller.signal });
    assert.deepEqual(result, { code: 130 });
    if (stage === 'before') assert.deepEqual(sdk.events(), []);
    else {
      assert.deepEqual(sdk.events().slice(-2), [stage, 'kill']);
      assert.equal(sdk.events().filter((event) => event === 'kill').length, 1);
      assert.equal(sdk.calls.at(-1)[1].signal, undefined);
    }
    assert.deepEqual(await readdir(args.directory), []);
  }
});

test('an in-flight command is interrupted by kill without waiting for it to finish', async (t) => {
  const args = await fixture(t);
  const controller = new AbortController();
  const stopped = Promise.withResolvers();
  const sdk = mockE2B({
    async step(_cmd, opts) {
      controller.abort();
      assert.ok(opts.signal.aborted);
      await stopped.promise;
      throw providerFailure();
    },
    kill() {
      stopped.resolve();
    },
  });
  const result = await executeE2B({ ...args, connect: sdk.connect, signal: controller.signal });
  assert.deepEqual(result, { code: 130 });
  assert.deepEqual(sdk.events(), ['create', 'check', 'upload', 'unpack', 'step', 'kill']);
  assert.deepEqual(await readdir(args.directory), []);
});
