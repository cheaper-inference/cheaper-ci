import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { stat, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { RUNNER_VERSION } from './runner-install.js';

const run = promisify(execFile);
const nodeImage = 'node:22-bookworm';
const workerImage = 'ghcr.io/actions/actions-runner:' + RUNNER_VERSION;
const jobDir = '/tmp/cheaper-ci-job';

const safeError = Symbol('local diagnostic');
function problem(message) {
  return Object.assign(new Error(message), { [safeError]: true, publicMessage: message });
}
export function requireModalCredentials() {
  if (!process.env.MODAL_TOKEN_ID?.trim() || !process.env.MODAL_TOKEN_SECRET?.trim())
    throw problem('Cloud execution requires MODAL_TOKEN_ID and MODAL_TOKEN_SECRET.');
}
async function createClient() {
  requireModalCredentials();
  const { ModalClient } = await import('modal').catch(() => {
    throw problem('Install the optional modal dependency for cloud execution.');
  });
  return new ModalClient({
    tokenId: process.env.MODAL_TOKEN_ID,
    tokenSecret: process.env.MODAL_TOKEN_SECRET,
  });
}

// Every allocation has a provider-side lifetime even when this client disconnects.
async function inSandbox({ image, timeoutSeconds, signal, connect = createClient }, action) {
  if (signal?.aborted) return { code: 130 };
  let client,
    box,
    terminating,
    stage = 'connecting';
  function terminate() {
    if (box)
      terminating ??= Promise.resolve()
        .then(() => box.terminate({ wait: true }))
        .then(
          () => true,
          () => false,
        );
    return terminating;
  }
  const timeoutMs = timeoutSeconds * 1000;
  try {
    client = await connect();
    stage = 'opening the app';
    const app = await client.apps.fromName('cheaper-ci', { createIfMissing: true });
    if (signal?.aborted) return { code: 130 };
    stage = 'starting a disposable sandbox';
    box = await client.sandboxes.create(app, client.images.fromRegistry(image), {
      cpu: 2,
      cpuLimit: 2,
      memoryMiB: 4096,
      memoryLimitMiB: 4096,
      timeoutMs,
    });
    signal?.addEventListener('abort', terminate, { once: true });
    if (signal?.aborted) return { code: 130 };
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    const result = await action(box, remaining, (s) => {
      stage = s;
    });
    return signal?.aborted ? { code: 130 } : result;
  } catch (error) {
    if (signal?.aborted) return { code: 130 };
    if (error?.[safeError]) throw error;
    if (/Timeout/.test(error?.name)) return { code: 124, timedOut: true };
    throw problem('Modal failed while ' + stage + '. Check the app and sandbox logs before retrying.');
  } finally {
    signal?.removeEventListener('abort', terminate);
    const cleaned = await terminate();
    client?.close();
    if (cleaned === false)
      throw problem('Could not confirm sandbox teardown. Inspect the cheaper-ci app in Modal.');
  }
}
async function pipe(stream, kind, onLog) {
  for await (const chunk of stream) await onLog(kind, Buffer.from(chunk));
}
async function step(box, args, opts, onLog) {
  const proc = await box.exec(args, { ...opts, mode: 'binary' });
  const [code] = await Promise.all([
    proc.wait(),
    pipe(proc.stdout, 'stdout', onLog),
    pipe(proc.stderr, 'stderr', onLog),
  ]);
  return code;
}

export async function executeCloud({ job, snapshot, directory, signal, onLog = () => {}, connect }) {
  if (signal?.aborted) return { code: 130 };
  const archive = join(directory, 'job-' + randomUUID() + '.tgz');
  try {
    await run('/usr/bin/tar', ['-czf', archive, '-C', snapshot.path, '.'], {
      env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' },
      timeout: 60000,
      signal,
    });
    if ((await stat(archive)).size > 200 * 1024 * 1024)
      throw problem('Snapshot exceeds the 200 MiB compressed upload limit.');
    return await inSandbox(
      { image: nodeImage, timeoutSeconds: job.timeoutSeconds, signal, connect },
      async (box, remaining, setStage) => {
        setStage('uploading the source snapshot');
        await box.filesystem.copyFromLocal(archive, '/tmp/cheaper-ci-snapshot.tgz');
        setStage('preparing the workspace');
        const code = await step(
          box,
          [
            '/bin/sh',
            '-ec',
            'mkdir -m 700 ' +
              jobDir +
              ' && tar -xzf /tmp/cheaper-ci-snapshot.tgz -C ' +
              jobDir +
              ' && chmod -R u+w ' +
              jobDir +
              ' && rm /tmp/cheaper-ci-snapshot.tgz',
          ],
          { timeoutMs: remaining() },
          onLog,
        );
        if (code !== 0) throw problem('Could not prepare the cloud workspace.');
        setStage('executing a job');
        for (const args of job.steps) {
          if (signal?.aborted) return { code: 130 };
          const code = await step(
            box,
            args,
            { env: { ...job.env, CI: 'true' }, workdir: jobDir, timeoutMs: remaining() },
            onLog,
          );
          if (code !== 0) return { code };
        }
        return { code: 0 };
      },
    );
  } catch (error) {
    if (signal?.aborted && !error?.[safeError]) return { code: 130 };
    throw error;
  } finally {
    await rm(archive, { force: true });
  }
}

// The listener consumes its single-use configuration through stdin and the
// runner input environment. Neither provider command history nor job arguments
// contain the credential. No controller or Modal credentials go into the box.
export async function executeCloudWorker({ jitConfig, timeoutSeconds, signal, connect }) {
  return inSandbox(
    { image: workerImage, timeoutSeconds, signal, connect },
    async (box, remaining, setStage) => {
      setStage('running the GitHub listener');
      const cmd =
        'IFS= read -r ACTIONS_RUNNER_INPUT_JITCONFIG || exit 1; export ACTIONS_RUNNER_INPUT_JITCONFIG; exec ./bin/Runner.Listener run';
      const proc = await box.exec(['/bin/bash', '-ec', cmd], {
        workdir: '/home/runner',
        timeoutMs: remaining(),
        stdout: 'ignore',
        stderr: 'ignore',
      });
      if (signal?.aborted) return { code: 130 };
      await proc.stdin.writeText(jitConfig + '\n');
      await proc.stdin.close();
      return { code: await proc.wait() };
    },
  );
}
