import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installRunner, runnerRelease, RUNNER_VERSION } from '../src/runner-install.js';

const supported = ['linux', 'darwin'].includes(process.platform) && ['arm64', 'x64'].includes(process.arch);
const local = supported ? test : test.skip;

test('pins the four official actions/runner release assets and rejects unsupported hosts', () => {
  // GitHub release 484953556. These values are a snapshot, never fetched during tests.
  assert.equal(RUNNER_VERSION, '2.339.1');
  for (const [platform, arch, key, sha256] of [
    ['linux', 'arm64', 'linux-arm64', 'e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0'],
    ['linux', 'x64', 'linux-x64', '54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f'],
    ['darwin', 'arm64', 'osx-arm64', '7858ee3f0b31047857e4d2a5ab1858ac57dc585152033cc3c806434376826962'],
    ['darwin', 'x64', 'osx-x64', 'f959dbe3ace5e5a606cddbdd3ea71f0fedaffcb9b65e1d1e12732a4282287c35'],
  ]) {
    const name = `actions-runner-${key}-2.339.1`;
    assert.deepEqual(runnerRelease(platform, arch), {
      name,
      sha256,
      url: `https://github.com/actions/runner/releases/download/v2.339.1/${name}.tar.gz`,
    });
  }
  assert.throws(() => runnerRelease('linux', 'arm'), /x64 or arm64/);
  assert.throws(() => runnerRelease('win32', 'x64'), /Linux or macOS/);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'cheaper-ci-runner-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'cache with spaces');
  const target = join(directory, runnerRelease().name);
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected download');
  });
  return { root, directory, target, fetch };
}

local('refuses an arbitrary download version or an unknown cache entry', async (t) => {
  const { directory, target, fetch } = await fixture(t);
  await assert.rejects(installRunner({ directory, version: '../../main' }), /pinned/);
  await mkdir(target, { recursive: true, mode: 0o700 });
  await writeFile(join(target, 'important'), 'keep');
  await assert.rejects(installRunner({ directory }), /Refusing/);
  assert.equal(await readFile(join(target, 'important'), 'utf8'), 'keep');
  assert.equal(fetch.mock.callCount(), 0);
});

local('refuses a symlink in place of the target', async (t) => {
  const { root, directory, target, fetch } = await fixture(t);
  await mkdir(directory, { mode: 0o700 });
  await symlink(root, target);
  await assert.rejects(installRunner({ directory }), /Refusing/);
  assert.equal(fetch.mock.callCount(), 0);
});

local('checks SHA-256 before tar and cleans up HTTP and integrity failures', async (t) => {
  const { directory, fetch } = await fixture(t);
  fetch.mock.mockImplementationOnce(async () => new Response('unauthorized', { status: 403 }));
  fetch.mock.mockImplementationOnce(async () => new Response('not a tarball'), 1);
  await assert.rejects(installRunner({ directory }), /HTTP 403/);
  await assert.rejects(installRunner({ directory }), /SHA-256 mismatch/);
  assert.deepEqual(await readdir(directory), []);
});

local('two simultaneous installs extract one verified archive and reuse the clean template', async (t) => {
  const { root, directory, target, fetch } = await fixture(t);
  const files = ['run.sh', 'config.sh', 'bin/Runner.Listener'];
  await mkdir(join(root, 'bin'));
  for (const file of files) await writeFile(join(root, file), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const archive = execFileSync('/usr/bin/tar', ['-czf', '-', '-C', root, ...files], {
    env: { PATH: '/usr/bin:/bin' },
  });
  const release = runnerRelease();
  fetch.mock.mockImplementation(async (url, options) => {
    assert.equal(url, release.url);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers, undefined);
    return new Response(archive);
  });
  // Accept only the local fixture in place of the large official archive.
  const createHash = crypto.createHash;
  const digest = createHash('sha256').update(archive).digest('hex');
  t.mock.method(crypto, 'createHash', (algorithm) => {
    const hash = createHash(algorithm);
    return {
      update: (chunk) => hash.update(chunk),
      digest(encoding) {
        assert.equal(algorithm, 'sha256');
        assert.equal(hash.digest(encoding), digest);
        return release.sha256;
      },
    };
  });
  const results = await Promise.all([
    installRunner({ directory }),
    installRunner({ directory, version: 'v' + RUNNER_VERSION }),
  ]);
  assert.deepEqual(results, [target, target]);
  assert.equal(await installRunner({ directory }), target);
  assert.deepEqual(await readdir(directory), [release.name]);
  assert.equal(await readFile(join(target, 'run.sh'), 'utf8'), '#!/bin/sh\nexit 1\n');
  await writeFile(join(target, '.runner'), 'registered');
  await assert.rejects(installRunner({ directory }), /Refusing/);
  assert.equal(fetch.mock.callCount(), 1);
});
