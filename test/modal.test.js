import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeCloud, executeCloudWorker, requireModalCredentials } from '../src/modal.js';

const privateValue = 'test-local-credential-never-upload';
const jitConfig = 'SklUIHRlc3QgdmFsdWU=';

function setCredentials(t, value) {
  for (const name of ['MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET', 'GH_TOKEN']) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
}

function stream(...chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });
}

// All entry points take this injected client. No SDK calls or credentials are needed.
function fakeModal({ upload, create, exec, terminate } = {}) {
  const calls = [],
    input = [];
  const box = {
    filesystem: {
      async copyFromLocal(local, remote) {
        calls.push(['copy', local, remote]);
        await upload?.(local, remote);
      },
    },
    async exec(argv, options) {
      calls.push(['exec', argv, options]);
      return {
        stdout: stream(),
        stderr: stream(),
        stdin: {
          async writeText(value) {
            input.push(value);
          },
          async close() {
            input.push(null);
          },
        },
        wait: async () => 0,
        ...(await exec?.(argv, options)),
      };
    },
    async terminate(options) {
      calls.push(['terminate', options]);
      return terminate?.();
    },
  };
  const client = {
    apps: {
      async fromName(name, options) {
        calls.push(['app', name, options]);
        return 'fake-app';
      },
    },
    images: { fromRegistry: (tag) => tag },
    sandboxes: {
      async create(app, image, options) {
        calls.push(['create', app, image, options]);
        await create?.();
        return box;
      },
    },
    close() {
      calls.push(['close']);
    },
  };
  return {
    connect: async () => {
      calls.push(['connect']);
      return client;
    },
    calls,
    input,
    events: () => calls.map(([name]) => name),
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cheaper-ci-modal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'snapshot with spaces'),
    directory = join(root, 'archives');
  await mkdir(path);
  await mkdir(directory);
  await writeFile(join(path, 'hello.txt'), 'file copied from snapshot');
  const job = {
    timeoutSeconds: 45,
    steps: [
      ['node', '--version'],
      ['node', 'script with spaces.js', 'a b; literal'],
    ],
    env: { COLOR: 'blue' },
  };
  const logs = [];
  const onLog = (kind, chunk) => logs.push([kind, chunk]);
  return { snapshot: { path }, directory, job, logs, onLog };
}

test('uploads a real tarball, runs argv steps in order and strips controller credentials', async (t) => {
  setCredentials(t, privateValue);
  const args = await fixture(t);
  let content;
  const modal = fakeModal({
    upload(local) {
      content = execFileSync('/usr/bin/tar', ['-xOzf', local], { encoding: 'utf8' });
    },
    exec([cmd]) {
      if (cmd === 'node') return { stdout: stream([255, 0]), stderr: stream([10]) };
    },
  });
  const result = await executeCloud({ ...args, connect: modal.connect });
  assert.deepEqual(result, { code: 0 });
  assert.equal(content, 'file copied from snapshot');
  assert.deepEqual(await readdir(args.directory), []);
  assert.deepEqual(modal.events(), [
    'connect',
    'app',
    'create',
    'copy',
    'exec',
    'exec',
    'exec',
    'terminate',
    'close',
  ]);
  assert.deepEqual(modal.calls.at(-2), ['terminate', { wait: true }]);
  const [, , image, resources] = modal.calls[2];
  assert.match(image, /^node:22/);
  assert.equal(resources.timeoutMs, args.job.timeoutSeconds * 1000);
  assert.equal(resources.cpuLimit, 2);
  assert.equal(resources.memoryLimitMiB, 4096);
  assert.equal(modal.calls[3][2], '/tmp/cheaper-ci-snapshot.tgz');
  const jobs = modal.calls.slice(5, 7);
  assert.deepEqual(
    jobs.map(([, argv]) => argv),
    args.job.steps,
  );
  for (const [, , options] of jobs) {
    assert.equal(options.mode, 'binary');
    assert.equal(options.workdir, '/tmp/cheaper-ci-job');
    assert.deepEqual(options.env, { COLOR: 'blue', CI: 'true' });
    assert.ok(options.timeoutMs > 0 && options.timeoutMs <= resources.timeoutMs);
  }
  assert.equal(JSON.stringify(modal.calls).includes(privateValue), false);
  assert.equal(args.logs.length, 4);
  for (const [kind, chunk] of args.logs) {
    assert.deepEqual(chunk, Buffer.from(kind === 'stdout' ? [255, 0] : [10]));
  }
});

test('nonzero command stops later steps, preserves exit status and releases cloud and local resources', async (t) => {
  const args = await fixture(t);
  const modal = fakeModal({ exec: ([cmd]) => (cmd === 'node' ? { wait: async () => 17 } : {}) });
  assert.deepEqual(await executeCloud({ ...args, connect: modal.connect }), { code: 17 });
  assert.equal(modal.events().filter((event) => event === 'exec').length, 2);
  assert.deepEqual(modal.events().slice(-2), ['terminate', 'close']);
  assert.deepEqual(await readdir(args.directory), []);
});

test('redacts provider error text and cleans up only allocated resources', async (t) => {
  const args = await fixture(t);
  for (const stage of ['create', 'upload', 'exec', 'terminate']) {
    const modal = fakeModal({
      [stage]: () => {
        throw Object.assign(new Error(privateValue), { publicMessage: privateValue });
      },
    });
    await assert.rejects(executeCloud({ ...args, connect: modal.connect }), (error) => {
      assert.ok(error.publicMessage);
      assert.equal(String(error.stack).includes(privateValue), false);
      assert.equal(error.publicMessage.includes(privateValue), false);
      return true;
    });
    assert.equal(modal.events().at(-1), 'close');
    assert.equal(modal.events().filter((e) => e === 'terminate').length, stage === 'create' ? 0 : 1);
    assert.deepEqual(await readdir(args.directory), []);
  }
});

test('timeout is distinct from exit failure and still terminates the sandbox', async (t) => {
  const args = await fixture(t);
  const modal = fakeModal({
    exec() {
      throw Object.assign(new Error(privateValue), { name: 'TimeoutError' });
    },
  });
  assert.deepEqual(await executeCloud({ ...args, connect: modal.connect }), { code: 124, timedOut: true });
  assert.deepEqual(modal.events().slice(-2), ['terminate', 'close']);
  assert.deepEqual(await readdir(args.directory), []);
});

test('aborting active execution terminates once, closes the client and removes the tarball', async (t) => {
  const args = await fixture(t);
  const controller = new AbortController();
  const modal = fakeModal({
    exec([cmd]) {
      if (cmd === 'node')
        return {
          wait: async () => {
            controller.abort();
            throw new Error('Sandbox terminated');
          },
        };
    },
  });
  const result = await executeCloud({ ...args, connect: modal.connect, signal: controller.signal });
  assert.equal(result.code, 130);
  assert.deepEqual(modal.events().slice(-3), ['exec', 'terminate', 'close']);
  assert.deepEqual(await readdir(args.directory), []);
});

test('JIT configuration is written only to stdin with EOF before the listener waits', async (t) => {
  setCredentials(t, privateValue);
  const observed = [];
  const modal = fakeModal({
    exec() {
      return {
        wait: async () => {
          observed.push(...modal.input);
          return 9;
        },
      };
    },
  });
  const result = await executeCloudWorker({ jitConfig, timeoutSeconds: 90, connect: modal.connect });
  assert.deepEqual(result, { code: 9 });
  assert.deepEqual(observed, [jitConfig + '\n', null]);
  assert.deepEqual(modal.events(), ['connect', 'app', 'create', 'exec', 'terminate', 'close']);
  assert.match(modal.calls[2][2], /actions-runner/);
  assert.equal(modal.calls[2][3].timeoutMs, 90000);
  const [, argv, options] = modal.calls[3];
  assert.match(argv.join(' '), /ACTIONS_RUNNER_INPUT_JITCONFIG/);
  assert.match(argv.join(' '), /Runner\.Listener run/);
  assert.equal(options.stdout, 'ignore');
  assert.equal(options.stderr, 'ignore');
  assert.ok(!JSON.stringify(modal.calls).includes(jitConfig));
  assert.ok(!JSON.stringify(modal.calls).includes(privateValue));
});

test('JIT failure redacts provider payload and cancellation never transmits configuration', async () => {
  const failure = fakeModal({
    exec: () => ({
      stdin: {
        writeText: async () => {
          throw new Error(jitConfig);
        },
      },
    }),
  });
  await assert.rejects(
    executeCloudWorker({ jitConfig, timeoutSeconds: 90, connect: failure.connect }),
    (error) => {
      assert.ok(!String(error.stack).includes(jitConfig));
      return true;
    },
  );
  assert.deepEqual(failure.events().slice(-2), ['terminate', 'close']);
  for (const early of [true, false]) {
    const controller = new AbortController();
    const modal = fakeModal({ create: () => controller.abort() });
    if (early) controller.abort();
    const result = await executeCloudWorker({
      jitConfig,
      timeoutSeconds: 90,
      connect: modal.connect,
      signal: controller.signal,
    });
    assert.equal(result.code, 130);
    assert.deepEqual(modal.input, []);
    assert.deepEqual(modal.events(), early ? [] : ['connect', 'app', 'create', 'terminate', 'close']);
  }
});

test('credential preflight never contacts the provider or prints the supplied credential', (t) => {
  setCredentials(t, privateValue);
  process.env.MODAL_TOKEN_ID = '';
  assert.throws(() => requireModalCredentials(), /MODAL_TOKEN_ID/);
  process.env.MODAL_TOKEN_ID = privateValue;
  assert.doesNotThrow(() => requireModalCredentials());
});

test('cancellation before packing or during a successful final wait always returns 130', async (t) => {
  const args = await fixture(t);
  const idle = fakeModal();
  const early = await executeCloud({ ...args, signal: AbortSignal.abort(), connect: idle.connect });
  assert.equal(early.code, 130);
  assert.deepEqual(idle.calls, []);
  const controller = new AbortController();
  const late = fakeModal({
    exec(argv) {
      if (argv[1] === 'script with spaces.js') {
        return {
          wait: async () => {
            controller.abort();
            return 0;
          },
        };
      }
    },
  });
  const result = await executeCloud({ ...args, signal: controller.signal, connect: late.connect });
  assert.equal(result.code, 130);
  assert.deepEqual(late.events().slice(-3), ['exec', 'terminate', 'close']);
  assert.deepEqual(await readdir(args.directory), []);
});

test('awaits asynchronous log sinks and supports execution without a sink', async (t) => {
  const args = await fixture(t);
  const exec = () => ({ stdout: stream([65]) });
  const silent = fakeModal({ exec });
  assert.deepEqual(await executeCloud({ ...args, connect: silent.connect, onLog: undefined }), { code: 0 });
  const active = fakeModal({ exec });
  const log = [];
  const onLog = async (kind, chunk) => {
    await new Promise((resolve) => setImmediate(resolve));
    log.push([kind, chunk.toString(), active.events().includes('terminate')]);
  };
  await executeCloud({ ...args, connect: active.connect, onLog });
  assert.deepEqual(
    log,
    Array.from({ length: 3 }, () => ['stdout', 'A', false]),
  );
  assert.deepEqual(await readdir(args.directory), []);
});
