import { execFile } from 'node:child_process';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parseDocument } from 'yaml';
import { selectTests } from './selection.js';

const exec = promisify(execFile);
const jobKeys = ['steps', 'needs', 'timeoutSeconds', 'estimatedSeconds', 'env', 'selection'];
const protectedEnv =
  /^(?:PATH|HOME|SHELL|IFS|ENV|BASH_ENV|ZDOTDIR|TMP|TEMP|TMPDIR|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|(?:DYLD|LD|GIT|GITHUB|RUNNER|CCI|CHEAPER_CI|GH|SSH|BASH|NPM_CONFIG|AWS|DOCKER|XDG|MODAL)_.*|(?:.*_)?(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY))$/i;

function mapping(value, label, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`Expected ${label} to be a mapping.`);
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(Object.prototype, key) || (allowed && !allowed.includes(key)))
      throw new Error(`Unknown or reserved field in ${label}: ${JSON.stringify(key)}`);
  }
  return value;
}

function argv(step) {
  if (
    !Array.isArray(step) ||
    !step.length ||
    step.some((arg) => typeof arg !== 'string' || arg.includes('\0')) ||
    !step[0].trim() ||
    /[\r\n]/.test(step[0])
  ) {
    throw new Error('Each step must be a nonempty argv array of strings.');
  }
  return [...step];
}

function jobSpec(id, spec) {
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)) throw new Error('Invalid job id.');
  const {
    steps,
    env = {},
    needs = [],
    timeoutSeconds = 600,
    estimatedSeconds = 60,
    selection,
  } = mapping(spec, id, jobKeys);
  if (!Array.isArray(steps) || !steps.length) throw new Error(`${id} requires nonempty steps.`);
  if (
    !Array.isArray(needs) ||
    needs.some((key) => typeof key !== 'string') ||
    new Set(needs).size !== needs.length
  )
    throw new Error(`${id}.needs must list distinct job ids.`);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 86400)
    throw new Error(`${id}.timeoutSeconds must be an integer from 1 to 86400.`);
  if (!Number.isFinite(estimatedSeconds) || estimatedSeconds <= 0 || estimatedSeconds > 86400)
    throw new Error(`${id}.estimatedSeconds must be positive and at most 86400.`);
  for (const [key, value] of Object.entries(mapping(env, `${id}.env`))) {
    if (
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(key) ||
      protectedEnv.test(key) ||
      typeof value !== 'string' ||
      /[\0\r\n]/.test(value)
    )
      throw new Error(`Invalid or protected env entry in ${id}. Use simple names and single-line strings.`);
  }
  const commands = steps.map(argv);
  if (selection !== undefined) {
    const { input, base = 'HEAD' } = mapping(selection, `${id}.selection`, ['input', 'base']);
    if (
      typeof input !== 'string' ||
      !input.trim() ||
      typeof base !== 'string' ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.\/-]*(?:\^|~\d+)?$/.test(base) ||
      base.includes('..')
    )
      throw new Error('Expected selection.input and an optional local Git base ref.');
    if (
      commands.length !== 1 ||
      commands[0].length !== 2 ||
      commands[0][0] !== 'node' ||
      commands[0][1] !== '--test'
    )
      throw new Error('Test selection requires a single [node, --test] step.');
  }
  return { id, steps: commands, needs, timeoutSeconds, estimatedSeconds, env };
}

// Never let a missing explicit file, symlink or malformed config silently select an npm script.
async function localFile(root, name, optional = false) {
  if (typeof name !== 'string' || !name.trim() || /[\0\r\n]/.test(name))
    throw new Error('Expected a project file path.');
  const target = resolve(root, name);
  const local = relative(root, target);
  if (!local || /^\.\.(?:[\\/]|$)/.test(local) || isAbsolute(local))
    throw new Error('Plan and input paths must stay inside the project.');
  const info = await lstat(target).catch((error) => {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  });
  if (!info) return null;
  if (!info.isFile() || (await realpath(target)) !== target)
    throw new Error('Expected a regular project file without symlinks.');
  return target;
}

async function readInput(path, maxBytes) {
  if ((await lstat(path)).size > maxBytes) throw new Error('Project input exceeds the supported size.');
  return readFile(path, 'utf8');
}

async function git(root, ...args) {
  const { stdout } = await exec(
    '/usr/bin/git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
    {
      cwd: root,
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_LAZY_FETCH: '1',
      },
    },
  );
  if (stdout.includes('\uFFFD')) throw new Error('Invalid Git path encoding.');
  return stdout;
}

// Include untracked files and both sides of renames. Never trust a cached diff.
async function changedFiles(root, base) {
  const top = await git(root, 'rev-parse', '--show-toplevel');
  if (top.trimEnd() !== root) throw new Error('Not a project root.');
  const sha = (await git(root, 'rev-parse', '--verify', base + '^{commit}')).trim();
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Missing base.');
  const diff = await git(
    root,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--name-only',
    '-z',
    sha,
    '--',
  );
  const untracked = await git(root, 'ls-files', '--others', '--exclude-standard', '-z');
  return [...new Set((diff + untracked).split('\0').filter(Boolean))].sort();
}

// Conservative superset of Node test discovery. Unclear filenames or extra tests force a full run.
async function inventory(root, prefix = '') {
  const found = [];
  for (const entry of await readdir(resolve(root, prefix), { withFileTypes: true })) {
    if (['node_modules', '.git', '.cheaper-ci'].includes(entry.name)) continue;
    const path = prefix + entry.name;
    if (entry.isSymbolicLink()) throw new Error('Ambiguous test inventory.');
    if (entry.isDirectory()) found.push(...(await inventory(root, path + '/')));
    else if (/(?:^|\/)test\/.*\.[cm]?[jt]s$|(?:^|[\/.\-_])test(?:-[^/]*)?\.[cm]?[jt]s$/i.test(path)) {
      if (!entry.isFile() || !/^[a-zA-Z0-9_./ -]+$/.test(path)) throw new Error('Ambiguous test path.');
      found.push(path);
    }
  }
  return found.sort();
}

const fullSuite = (reason) => ({ mode: 'full', reasons: [reason] });

async function chooseTests(root, source, { input, base = 'HEAD' }) {
  try {
    const evidence = JSON.parse(await readInput(await localFile(root, input), 16 * 1024 * 1024));
    mapping(evidence, 'selection input', ['files', 'coverage', 'changed']);
    mapping(evidence.coverage, 'coverage', ['byTest', 'alwaysFull']);
    const changed = await changedFiles(root, base);
    const matches = (list, actual) =>
      Array.isArray(list) &&
      list.length === actual.length &&
      [...list].sort().every((file, i) => file === actual[i]);
    if (evidence.changed !== undefined && !matches(evidence.changed, changed))
      return fullSuite('Provided changes differ from the current Git diff.');
    if (changed.includes(source) || changed.includes(relative(root, resolve(root, input))))
      return fullSuite('The test plan or selection evidence changed.');
    if (!matches(evidence.files, await inventory(root)))
      return fullSuite('Current test files differ from the inventory.');
    return selectTests({ files: evidence.files, coverage: evidence.coverage, changed });
  } catch {
    return fullSuite('Selection input, test inventory or Git comparison unavailable or invalid.');
  }
}

export async function loadPlan({ root = process.cwd(), file, command, full = false } = {}) {
  if (command !== undefined) {
    return { version: 1, source: 'command', jobs: [jobSpec('command', { steps: [command] })] };
  }
  root = await realpath(root);
  const path = await localFile(root, file ?? 'cheaper-ci.yml', file === undefined);
  if (!path) {
    const manifest = await localFile(root, 'package.json', true);
    const script = manifest && JSON.parse(await readInput(manifest, 1024 * 1024))?.scripts?.test;
    if (typeof script !== 'string' || !script.trim())
      throw new Error('No cheaper-ci.yml or npm test script. Provide an explicit command.');
    const steps = [];
    if (
      (await localFile(root, 'npm-shrinkwrap.json', true)) ||
      (await localFile(root, 'package-lock.json', true))
    )
      steps.push(['npm', 'ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund']);
    steps.push(['npm', 'test']);
    return { version: 1, source: 'package.json', jobs: [jobSpec('test', { steps })] };
  }
  const doc = parseDocument(await readInput(path, 512 * 1024), { prettyErrors: false, stringKeys: true });
  if (doc.errors.length || doc.warnings.length) throw new Error('Invalid plan YAML or duplicate keys.');
  const plan = mapping(doc.toJS({ maxAliasCount: 0 }), 'plan', ['version', 'jobs']);
  if (plan.version !== 1) throw new Error('Expected plan version 1.');
  const specs = Object.entries(mapping(plan.jobs, 'jobs'));
  if (!specs.length || specs.length > 256) throw new Error('A plan requires 1 to 256 jobs.');
  const jobs = specs.map(([id, spec]) => jobSpec(id, spec));
  orderedReady(jobs, {}); // Validate the entire graph before reading optional selection data.
  const source = relative(root, path);
  for (const job of jobs) {
    const selection = plan.jobs[job.id].selection;
    if (!selection) continue;
    job.selection = full ? fullSuite('Full suite requested.') : await chooseTests(root, source, selection);
    if (job.selection.mode === 'subset') job.steps[0].push(...job.selection.files);
  }
  return { version: 1, source, jobs };
}

/** Longest remaining chain first. Tied chains retain plan order. */
export function orderedReady(jobs, statuses, timings = {}) {
  const children = new Map(jobs.map((job) => [job.id, []]));
  if (children.size !== jobs.length) throw new Error('Duplicate job id.');
  for (const job of jobs) {
    for (const dependency of job.needs) {
      if (!children.has(dependency))
        throw new Error(`Unknown dependency in ${job.id}: ${JSON.stringify(dependency)}`);
      children.get(dependency).push(job);
    }
  }
  const lengths = new Map(),
    visiting = new Set();
  function length(job) {
    if (visiting.has(job.id)) throw new Error(`Dependency cycle at ${job.id}.`);
    if (lengths.has(job.id)) return lengths.get(job.id);
    visiting.add(job.id);
    const downstream = Math.max(0, ...children.get(job.id).map(length));
    visiting.delete(job.id);
    const timing = timings[job.id];
    const seconds = Number.isFinite(timing) && timing > 0 ? timing : job.estimatedSeconds;
    const pending = (statuses[job.id] ?? 'pending') === 'pending';
    lengths.set(job.id, pending ? seconds + downstream : 0);
    return lengths.get(job.id);
  }
  for (const job of jobs) length(job);
  return jobs
    .filter(
      (job) =>
        (statuses[job.id] ?? 'pending') === 'pending' &&
        job.needs.every((id) => statuses[id] === 'success'),
    )
    .sort((a, b) => lengths.get(b.id) - lengths.get(a.id));
}
