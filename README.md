# Cheaper CI

**Run your checks on hardware you already own. GitHub and cloud workers are optional.**

Use a local command, an npm test script or a small YAML plan. Cheaper CI schedules independent checks in parallel, prioritizes long dependency chains and can reuse downloads and build caches. Local execution is the default. With overflow enabled, the scheduler compares your approved providers and picks the lowest estimated cost within your deadline. You can also prioritize speed.

## Get started

[Download v0.4.0](https://github.com/cheaper-inference/cheaper-ci/releases/tag/v0.4.0) · [Interactive routing demo](https://github.com/cheaper-inference/cheaper-ci/releases/download/v0.4.0/cheaper-ci-0.4.0-routing.html) · [MIT license](LICENSE)

On Linux or macOS with Node.js 22+, install the CLI from the GitHub release. In a trusted project with a `cheaper-ci.yml` plan or an npm test script, preview the jobs before running them.

```sh
npm install -g https://github.com/cheaper-inference/cheaper-ci/releases/download/v0.4.0/cheaper-ci-0.4.0.tgz
cheaper-ci run --dry-run
cheaper-ci run
```

To try it without installing a global command, clone the project and run the sample.

```sh
git clone https://github.com/cheaper-inference/cheaper-ci.git
cd cheaper-ci
npm ci --ignore-scripts --omit=optional
npm run standalone
```

## Compare providers offline

From the checkout above, run `npm run route -- --html routing.html`. Open the report and adjust the deadline, budget and available machines. The demo compares illustrative Docker, E2B and Modal offers using the same code that dispatches work. It starts no remote jobs. See [the provider guide](PROVIDERS.md) to configure your own rates and machines.

## Choose a workflow

The four-job sample runs without credentials and leaves a receipt with job timings and logs. Local jobs run with your account's permissions. Run only trusted code.

| Goal | Start here |
| --- | --- |
| Run checks without GitHub | [Local execution](EXECUTION.md) |
| Choose a remote provider | [Compare Docker, E2B and Modal](PROVIDERS.md) |
| Split up a test suite | [Plan format and optional test selection](examples/standalone/PLAN.md) |
| Keep existing GitHub Actions jobs | [Set up a private pool](scaleset/README.md) and use `runs-on: cheaper-ci` |
| Route a job to a hosted label when a machine is offline | [Hosted routing pilot](RUNNERS.md) |
| Measure potential savings before changing a workflow | [Read-only GitHub audit](#audit-a-real-repository) |

The GitHub pool and remote executors are experimental. Provider calls are simulated in the test suites. Use a dedicated host and a repository where all code is trusted.

## Try the hosted routing pilot

Use Node.js 22 or newer. From the source checkout, run these checks without credentials.

```sh
npm ci --ignore-scripts
node bin/cheaper-ci.js runner
node bin/cheaper-ci.js quote --offers examples/offers.json --duration 300 --markup 15
node --test test/lifecycle.test.js test/route.test.js
```

The last command exercises a disposable local process and cloud fallback with simulated GitHub responses. The sample prices are fictional. No workers are registered and no cloud jobs are launched by these commands.

Read the [private pilot guide](RUNNERS.md) to set up the controller and workflow. **Use only a dedicated machine and a fully trusted private repository.** Jobs execute directly on the host. The supplied workflow excludes pull requests. The hosted routing job can consume billable minutes. This routing pilot uses existing runner labels. The separate [provider router](PROVIDERS.md) can provision paid sandboxes.

## Try the audit demo

Use Node.js 22 or newer. From this checkout, run the following commands.

```sh
npm ci --ignore-scripts
npm test
npm run demo
```

Open `report.html` and choose **Hardware**. Adjust the runner count and relative speed. The demo uses synthetic data. Run `node bin/cheaper-ci.js --help` for all commands. You can also install the checkout with `npm install -g .` and use `cheaper-ci` from any repository.

## Audit a real repository

Sign in with [GitHub CLI](https://cli.github.com/) or supply an appropriate `GH_TOKEN`. Reading run metadata and the workflow requires Actions and Contents read access.

```sh
node bin/cheaper-ci.js audit --repo OWNER/REPO --workflow ci.yml \
  --limit 100 --save baseline.json --html audit.html
```

The default is the current GitHub repository, `ci.yml` and 50 completed pull request runs. The limit is 1–200. Each run costs at least one API call for jobs. Use `--json` for the analyzed report on stdout. Progress goes to stderr. Use `--save` for raw timing snapshots that can be replayed offline.

- **Overview** shows time to green, cancellations, job groups and recommendations. Select a bar to jump to the underlying run.
- **Hardware** compares one to twelve slots per runner type. Enter your own rate for a gross compute estimate.
- **Runs** lets you filter, follow links to GitHub and export visible rows as CSV.
- **Workflow** lists edits the patcher can make. It never merges a pull request.

```sh
node bin/cheaper-ci.js audit --input baseline.json --html replay.html
node bin/cheaper-ci.js capacity --input baseline.json --label ubuntu-latest --slots 6 --speed 0.75
node bin/cheaper-ci.js compare --before baseline.json --after followup.json
```

The capacity model replays successful, timed jobs from first attempts, including successful jobs in workflows that later failed or were cancelled. It matches a single exact runner label. Jobs take their observed start time and the first available local slot. Overflow goes directly to the cloud. A speed of 0.5 means each local job takes twice as long. The CLI supports up to 256 slots. The HTML view covers the eight busiest eligible labels.

This estimates potential capacity. It does not move jobs, benchmark hardware, enforce trust boundaries or model contention, queue delays, power, availability or dependency changes. Six processes on one machine share its CPU, RAM and disk. Measure them under concurrent load. Keep untrusted PRs and privileged workflows off persistent personal machines. See [GitHub runner security guidance](https://docs.github.com/en/actions/reference/security/secure-use).

### Did the machine actually get work?

```sh
node bin/cheaper-ci.js audit --repo OWNER/REPO --expect-runner office-mini
```

Use the exact registered runner name. Cheaper CI checks actual assignments for jobs with positive durations, regardless of their outcome. It returns exit code **3** if no match can be verified. A quiet period or unavailable data can also explain zero matches. Counts are saved without the registered names. Run this periodically from a separate machine if downtime matters.

### Reading the numbers

- Time to green is created-to-updated elapsed time on successful first attempts. The p90 uses nearest rank. Runner time adds job durations, including parallel work. Reruns are excluded. Skipped jobs and entries without usable timings cannot contribute compute.
- Job names identify tests heuristically. Shards named like `Test (shard 2/4)` are grouped. The longest job by total compute may finish before another required job.
- To estimate USD, pass `--rates rates.json` with one rate per label, for example `{"ubuntu-latest":{"perMinute":0.005,"roundSeconds":60}}`. This example rate is illustrative. Each job rounds up individually. Ambiguous or missing rates suppress the total. Credits, storage and discounts are omitted. Hardware estimates use a separate linear rate.
- `compare` requires disjoint, chronological snapshots from the same workflow and repository. Positive deltas mean a decline. Different changes or cache conditions can affect results. Repeated matched benchmarks are still needed to attribute improvements to a patch.
- If your selector logs `CHEAPER_CI_UNMAPPED=assets/icon.svg` on its own line when an unknown input forces a full run, use `--plan-job Plan` with its exact job name. This reads that job log on successful runs and extracts the first supported relative path. It also recognizes the “belongs to no category” diagnostic. It never stores the raw log. The reported test share describes observed work, not recoverable savings.

## Generate a workflow patch

```sh
node bin/cheaper-ci.js audit --repo OWNER/REPO --workflow ci.yml --patch changes.patch
# In a checkout matching the audited workflow, review first
git apply --check changes.patch
```

For an offline patch, combine `--input baseline.json` with `--source .github/workflows/ci.yml`. Use `demo --patch demo.patch` to see a patch against [the example](examples/ci.yml). If no change is supported, the program leaves any existing patch file untouched.

Automatic edits are intentionally narrow. Simple npm jobs on GitHub-hosted Ubuntu can gain npm download caching for setup-node v4 and per-PR cancellation for PR-only workflows. Verify that the project uses one root lockfile and that scripts are safe to interrupt. Ambiguous workflows, custom actions and deployment jobs require manual review. No test or permission changes are generated.

Only a live audit with an explicit `--repo OWNER/REPO --open-pr` can create a remote branch and draft PR. It checks the default-branch workflow bytes against a pinned commit before writing a single-file change. This needs additional write permissions for Contents, Workflows and Pull requests. A partial failure may leave a branch to inspect. Never enable this flag from untrusted CI input.

## Plan test work

```sh
node bin/cheaper-ci.js shards --input examples/timings.json --target 100 --setup 20 --current 4
node bin/cheaper-ci.js select --input examples/selection.json --check examples/full.json
```

**Sharding.** Use an array of `{path, seconds}` records or a Jest/Vitest JSON report with per-file millisecond timings. Pass `--root` for the report's original checkout if needed. The planner assigns longest files first to the shortest shard, then picks the lowest billed time meeting the target. For infeasible targets it returns the fastest tested layout and `meetsTarget: false`. It assumes serial files in each parallel job, a fixed setup per job and per-job rounding via `--billing`. A supplied current count is modeled with the same balancing algorithm.

For a compact GitHub Actions matrix use `--matrix --inventory files.json`. Supply the independently discovered current test inventory as a JSON array of relative paths. The CLI refuses stale or duplicate lists. Use the full suite on planning errors. Pass matrix filenames to the test runner as separate arguments, never as interpolated shell code.

**Selection.** [The sample](examples/selection.json) includes every current test file, changed paths and exact mappings by test. Map non-code dependencies such as CSS, fixtures and SQL explicitly. Add project-wide inputs to `coverage.alwaysFull`. Missing evidence, configuration changes, stale inventories or unknown paths force a full plan. A matching inventory alone cannot rule out stale dependencies.

`coverage --input per-test.json` imports Istanbul counters collected independently for each test file. The following miniature example has one covered source and an explicit non-code dependency.

```json
{
  "byTest": {"test/a.test.js": {"src/a.js": {"s": {"0": 1}}}},
  "assets": {"test/a.test.js": ["public/a.svg"]},
  "alwaysFull": ["scripts/bootstrap.sh"]
}
```

Each value in `byTest` should be that test file's own coverage-final.json object. A merged suite report cannot recover per-test relationships. Use the output as the selection input's `coverage` field.

Keep running the full suite. Use `select --check` with the independently executed full Jest/Vitest JSON report to look for missed failing files and incomplete results. Exit code **2** means the proposal missed a failure or the evidence was incomplete. This check evaluates the plan, so the test runner must still enforce its own exit status. The `select` command only proposes a plan. The standalone [run command](EXECUTION.md) can execute an opted-in subset.

## GitHub Action

Save this as `.github/workflows/ci-audit.yml` and run it from the Actions tab. Set `workflow` to the name of the file you want to audit. For a fixed revision, replace the release tag with the full SHA of a reviewed commit.

```yaml
name: Audit CI
on: workflow_dispatch
permissions:
  actions: read
  contents: read
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: cheaper-inference/cheaper-ci@v0.4.0
        id: audit
        with:
          workflow: ci.yml
          limit: '50'
```

The composite action requires Bash, GitHub CLI and access to npm. It writes a numeric job summary. The `report` output points to a local HTML file available to later steps. Nothing uploads the report automatically.

## Data handling and development

Snapshots and reports may include repository names, branch metadata, job and step names and file paths. Patches include neighboring workflow lines. Keep these files private. No telemetry, remote model or third-party analysis service is used. No background service starts on installation. Audits use GitHub CLI. Runner management and receipts call the GitHub.com REST API directly. The runner installer downloads a pinned GitHub release and verifies its archive checksum. Remote execution sends work to the selected provider only when explicitly enabled. Review the [data handling details](EXECUTION.md#optional-paid-overflow) first.

Run `npm test` for offline unit and CLI integration tests. GitHub write paths use mocks. The npm package includes the CLI, HTML assets and synthetic examples. Install the GitHub Action from the source repository, which also includes the lockfile.

MIT licensed.
