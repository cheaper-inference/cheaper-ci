import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { excluded, privateDirectory } from './snapshot.js';

const stat = (path) =>
  lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });

async function subtree(work, name) {
  let path = work;
  for (const segment of name.split('/')) {
    path = join(path, segment);
    const info = await stat(path);
    if (info && !info.isDirectory()) throw new Error('Unsafe cache path.');
  }
  return path;
}

async function copyTree(source, target) {
  if (!(await lstat(source)).isDirectory()) throw new Error('Expected a build cache directory.');
  await cp(source, target, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    force: false,
    errorOnExist: true,
    async filter(path) {
      const info = await lstat(path);
      if (!info.isFile() && !info.isDirectory()) throw new Error('Unsafe entry in build cache.');
      return !excluded(basename(path));
    },
  });
}

// Snapshot files always win. Stage restores outside the job tree so an invalid
// or incomplete cache can never leave a half-written directory in the job.
export async function restoreBuildCache(work, directory, paths = []) {
  if (
    !Array.isArray(paths) ||
    paths.some(
      (name) =>
        typeof name !== 'string' ||
        name
          .split('/')
          .some((part) => !/^[a-z0-9_.-]+$/i.test(part) || ['.', '..'].includes(part) || excluded(part)),
    )
  ) {
    throw new Error('Build cache paths must be safe project-relative directories.');
  }
  if (!paths.length) return async () => {};
  const root = await privateDirectory(directory);
  const selected = [];
  for (const name of new Set(paths)) {
    const key = 'cache-' + createHash('sha256').update(name).digest('hex');
    const slot = join(root, key);
    try {
      const dest = await subtree(work, name);
      if (await stat(dest)) continue;
      selected.push({ name, slot });
      if (!(await stat(slot))?.isDirectory()) continue;
      const stage = join(dirname(work), key);
      await copyTree(slot, stage);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await rename(stage, dest);
    } catch {
      // An unavailable or unsafe cache is a cold start.
    }
  }

  return async function saveBuildCache() {
    for (const { name, slot } of selected) {
      let stage;
      try {
        if ((await realpath(work)) !== work || (await realpath(root)) !== root) return;
        const source = await subtree(work, name);
        if (!(await stat(source))?.isDirectory()) continue;
        stage = await mkdtemp(join(root, '.pending-'));
        await copyTree(source, join(stage, 'next'));
        const previous = await stat(slot);
        if (previous && !previous.isDirectory()) continue;
        if (previous) await rename(slot, join(stage, 'previous'));
        await rename(join(stage, 'next'), slot);
      } catch {
        // A cache write failure does not change a test result.
      } finally {
        if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
      }
    }
  };
}
