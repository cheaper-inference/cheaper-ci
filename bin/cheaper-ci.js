#!/usr/bin/env node
import { runHost, hostPool } from '../src/runner-cli.js';
import { initWorkflow } from '../src/init.js';
import { chooseCloud } from '../src/offers.js';
import { githubRequest } from '../src/runner-api.js';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { analyze } from '../src/audit.js';
import { getWorkflow, fetchHistory } from '../src/github.js';
import { inspectWorkflow } from '../src/workflow.js';
import { openDraft } from '../src/pr.js';
import { terminal, html } from '../src/report.js';
import { hardwareOptions } from '../src/hardware.js';
import { demo } from '../src/demo.js';
import { parseTimings, planShards } from '../src/shards.js';
import { selectTests, checkSelection } from '../src/selection.js';
import { compareHistory } from '../src/compare.js';
import { importCoverage } from '../src/coverage.js';

const usage = `Cheaper CI · Run checks locally, with optional cloud overflow

  cheaper-ci route --providers FILE [--duration 300] [--policy cheapest|fastest]
                   [--deadline SECONDS] [--max-usd USD] [--worker] [--html FILE] [--json]
  cheaper-ci run [--root DIR] [--file cheaper-ci.yml] [--slots 1] [--auto]
                 [--cache] [--cache-path .next/cache] [--wait 30] [--state DIR]
                 [--cloud modal | --cloud auto --providers FILE]
                 [--cloud-slots 1 --max-cloud-jobs 1]
                 [--dry-run] [--full] [--json] [-- COMMAND ARG...]

  cheaper-ci runner [--install | --pause | --resume] [--state DIR]
  cheaper-ci runner --repo OWNER/REPO --check [--workflow cheaper-ci.yml]
  cheaper-ci runner --repo OWNER/REPO --start --trust-private [--workflow cheaper-ci.yml]
                    [--slots 6] [--idle SECONDS] [--cpus 2] [--memory 4096] [--disk 10240]
                    [--group 1] [--state DIR]
  cheaper-ci init --scale-set [--directory DIR] [--workflow cheaper-ci.yml]
  cheaper-ci init [--manual] [--directory DIR] [--pool linux-x64] [--default ubuntu-latest]
  cheaper-ci quote --offers offers.json [--duration 300] [--deadline 180] [--markup 10]
  cheaper-ci receipt --repo OWNER/REPO --run ID [--attempt 1] [--job Test]
                     [--pool linux-x64] [--key test] [--offers offers.json] [--markup 10] [--state DIR]
  cheaper-ci demo [--html demo.html] [--patch changes.patch]
  cheaper-ci audit [--repo OWNER/REPO] [--workflow ci.yml] [--limit 50]
                   [--expect-runner NAME] [--plan-job NAME] [--rates rates.json] [--save history.json]
                   [--html report.html] [--json] [--patch changes.patch] [--open-pr]
  cheaper-ci audit --input history.json [--source ci.yml] [--html report.html]
  cheaper-ci capacity --input history.json --label LABEL [--slots 6] [--speed 1]
  cheaper-ci compare --before old.json --after new.json
  cheaper-ci shards --input times.json --target 90 [--max 8] [--current 4]
                    [--setup 20] [--billing 1] [--root DIR] [--matrix] [--inventory files.json]
  cheaper-ci coverage --input istanbul.json [--root DIR]
  cheaper-ci select --input selection.json [--check full.json] [--root DIR]

Audit reads the default branch and completed pull request history via gh.
Use --plan-job to inspect that job's log for unmapped changes. --open-pr creates
a draft. runner --start registers disposable workers on a private repository.
runner by itself only probes hardware. init writes new files in the target checkout.
Model commands print JSON. Times are in seconds. See README for formats.`;

const specs = {
  route: 'providers duration policy deadline max-usd worker html json',
  run: 'providers root file slots auto cache cache-path wait state cloud cloud-slots max-cloud-jobs dry-run full json',
  runner:
    'repo workflow check start trust-private state slots idle cpus memory disk group install pause resume',
  init: 'directory pool workflow default manual scale-set',
  quote: 'offers duration deadline markup default',
  receipt: 'repo run attempt job pool key offers markup state',
  audit: 'repo workflow limit expect-runner plan-job rates save html json patch open-pr input source',
  demo: 'rates save html json patch',
  shards: 'input target max current setup billing root matrix inventory',
  capacity: 'input label slots speed',
  select: 'input check root',
  coverage: 'input root',
  compare: 'before after',
};
const bool = [
  'worker',
  'auto',
  'cache',
  'dry-run',
  'full',
  'manual',
  'scale-set',
  'install',
  'pause',
  'resume',
  'start',
  'trust-private',
  'json',
  'open-pr',
  'matrix',
];
const read = (file) => readFileSync(file, 'utf8');
function json(file) {
  if (!file) throw new Error('Missing required JSON input. See --help.');
  const source = read(file);
  try {
    return JSON.parse(source);
  } catch {
    throw new Error('Invalid JSON in ' + file);
  }
}
function save(file, data) {
  // A fresh private file replaces a previous report without following a symlink.
  const tmp = join(dirname(file), '.cheaper-ci-' + randomUUID());
  writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
  console.error('Wrote ' + file);
}
function repoName() {
  try {
    return execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20000,
    }).trim();
  } catch {
    throw new Error('Specify --repo OWNER/REPO or run inside a GitHub checkout with gh authenticated.');
  }
}
const print = (data) => console.log(JSON.stringify(data, null, 2));
const number = (n) => (n === undefined ? undefined : Number(n));

async function audit(o, sample) {
  if (o['open-pr'] && (sample || o.input || o.source || !o.repo))
    throw new Error('--open-pr requires a live audit with explicit --repo OWNER/REPO.');
  if (o['expect-runner'] && (o.input || o['open-pr']))
    throw new Error('Runner verification requires a live, read-only audit.');
  if (o.input && (o.repo || o.workflow || o.limit || o['plan-job']))
    throw new Error('Offline audit reads the repository and workflow from --input. Remove live flags.');
  if (o.source && !o.input) throw new Error('--source requires an offline --input snapshot.');
  const rates = o.rates ? json(o.rates) : {};
  let history, source;
  if (sample) {
    history = demo();
    source = read(new URL('../examples/ci.yml', import.meta.url));
  } else if (o.input) {
    history = json(o.input);
    if (o.source) source = read(o.source);
  } else {
    const repo = o.repo || repoName(),
      workflow = o.workflow || 'ci.yml';
    const config = {
      repo,
      workflow,
      limit: number(o.limit),
      planJob: o['plan-job'],
      expectRunner: o['expect-runner'],
      onProgress: console.error,
    };
    [source, history] = await Promise.all([getWorkflow(config), fetchHistory(config)]);
  }
  const report = analyze(history, { rates });
  if (history.dispatch) {
    const { matchingJobs, identifiedJobs, unknownJobs } = history.dispatch;
    report.dispatch = history.dispatch;
    report.findings.unshift({
      title: matchingJobs ? 'Runner activity confirmed' : 'No verified jobs for the expected runner',
      detail:
        matchingJobs +
        ' of ' +
        identifiedJobs +
        ' timed jobs with known runners matched the requested name. ' +
        unknownJobs +
        ' timed jobs had no runner name.' +
        (matchingJobs ? '' : ' Check registration, runner groups and workflow labels.'),
    });
    if (o['expect-runner'] && matchingJobs === 0) process.exitCode = 3;
  }
  report.demo = Boolean(history.demo);
  const work =
    source === undefined ? { changes: [], findings: [] } : inspectWorkflow(source, history.workflow);
  report.reviewed = source !== undefined;
  report.changes = work.changes;
  report.findings.push(...work.findings);
  if (o.patch && !source)
    throw new Error('For an offline patch, provide --source pointing to the workflow YAML.');
  if (o.save) save(o.save, JSON.stringify(history) + '\n');
  if (o.patch) {
    if (work.patch) save(o.patch, work.patch);
    else console.error('No supported changes. No patch written.');
  }
  if (o.html) save(o.html, html(report, hardwareOptions(history)));
  if (o['open-pr'] && work.updatedSource) {
    report.prUrl = await openDraft({
      repo: o.repo,
      workflow: history.workflow,
      source,
      updatedSource: work.updatedSource,
      changes: work.changes,
    });
  }
  if (o.json) print(report);
  else console.log(terminal(report));
}

async function main(args) {
  const separator = args[0] === 'run' ? args.indexOf('--') : -1;
  const command = separator < 0 ? undefined : args.splice(separator).slice(1);
  if (args[0] === 'pool-worker' || args[0] === 'pool-capacity') {
    if (args.length !== 1) throw new Error('Unexpected pool arguments.');
    return (await import('../src/pool.js')).readPoolRequest(args[0]);
  }
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') return console.log(usage);
  if (args[0] === '--version')
    return console.log(json(new URL('../package.json', import.meta.url)).version);
  const cmd = !args[0] || args[0].startsWith('-') ? 'audit' : args.shift();
  if (!Object.hasOwn(specs, cmd)) throw new Error('Unknown command. See cheaper-ci --help.');
  const options = Object.fromEntries(
    specs[cmd].split(' ').map((key) => [
      key,
      {
        multiple: key === 'cache-path',
        type: bool.includes(key) || (cmd === 'runner' && key === 'check') ? 'boolean' : 'string',
      },
    ]),
  );
  const { values: o } = parseArgs({ args, options });
  for (const [key, val] of Object.entries(o))
    if (typeof val === 'string' && !val.trim()) throw new Error('Empty --' + key);
  switch (cmd) {
    case 'route':
      return (await import('../src/providers.js')).routeCLI(o, save);
    case 'run':
      return (await import('../src/run.js')).runCLI(o, command);
    case 'runner': {
      const result = await runHost(o);
      if (result.readChecksPassed === false) process.exitCode = 3;
      return print(result);
    }
    case 'init':
      if (o['scale-set'] && (o.pool || o.default))
        throw new Error('Set the scale set platform and capacity in the operator configuration.');
      return print({
        created: await initWorkflow({
          directory: o.directory,
          manual: o.manual,
          scaleSet: o['scale-set'],
          pool: o.pool || hostPool,
          workflow: o.workflow,
          defaultLabel: o.default,
        }),
      });
    case 'quote':
      return print(
        chooseCloud(json(o.offers), {
          durationSeconds: number(o.duration),
          deadlineSeconds: number(o.deadline),
          markupPercent: number(o.markup),
          defaultLabel: o.default,
        }),
      );
    case 'receipt': {
      const { receipt } = await import('../src/receipt.js');
      const result = await receipt({
        repo: o.repo,
        runId: number(o.run),
        state: o.state,
        attempt: number(o.attempt),
        pool: o.pool || hostPool,
        key: o.key,
        jobName: o.job,
        offers: o.offers ? json(o.offers) : [],
        markupPercent: number(o.markup),
        request: githubRequest(process.env.GH_TOKEN || process.env.GITHUB_TOKEN),
      });
      if (!result.verified) process.exitCode = 3;
      return print(result);
    }
    case 'demo':
    case 'audit':
      return audit(o, cmd === 'demo');
    case 'compare':
      return print(compareHistory(json(o.before), json(o.after)));
    case 'coverage':
      return print(importCoverage(json(o.input), o.root));
    case 'select': {
      const plan = selectTests(json(o.input));
      if (!o.check) return print(plan);
      const check = checkSelection(plan, json(o.check), o.root);
      print({ ...plan, check });
      if (!check.complete || check.missedFailures.length) process.exitCode = 2;
      return;
    }
    case 'capacity': {
      const { simulateCapacity } = await import('../src/capacity.js');
      return print(
        simulateCapacity(json(o.input), { label: o.label, slots: number(o.slots), speed: number(o.speed) }),
      );
    }
    case 'shards': {
      const files = parseTimings(json(o.input), o.root);
      if (o.inventory) {
        const inventory = json(o.inventory);
        const set = new Set(files.map((f) => f.path));
        if (
          !Array.isArray(inventory) ||
          inventory.length !== set.size ||
          !inventory.every((path) => set.delete(path))
        ) {
          throw new Error('Timing data differs from the current test inventory. Run the full suite.');
        }
      }
      if (o.matrix && !o.inventory)
        throw new Error('--matrix requires --inventory with the current list of test files.');
      const plan = planShards({
        files,
        targetSeconds: number(o.target),
        setupSeconds: number(o.setup),
        billingSeconds: number(o.billing),
        maxShards: number(o.max),
        currentShards: number(o.current),
      });
      if (o.matrix) console.log(JSON.stringify(plan.matrix));
      else print(plan);
    }
  }
}
main(process.argv.slice(2)).catch((error) => {
  console.error('cheaper-ci: ' + error.message.replace(/[\x00-\x1f\x7f-\x9f]/g, ' '));
  process.exitCode = 1;
});
