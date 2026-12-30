# Run Cheaper CI

Use Linux or macOS and Node.js 22+. Use only projects and dependencies you trust. A local command runs with your account's file and network access. A temporary copy keeps normal generated files out of your checkout. It provides no security boundary.

## Start without GitHub

In the source checkout, install dependencies and run the four-job example.

```sh
npm ci --ignore-scripts
npm run standalone
```

The example runs syntax and smoke checks in parallel, then tests totals and checkout. The last job needs both test branches to pass. No account, remote, Docker daemon or external runner is involved. To omit the optional cloud SDKs, install with `npm ci --ignore-scripts --omit=optional`.

For other projects, install the local tarball with `npm install -g ./cheaper-ci-0.4.0.tgz` or use the absolute path to `bin/cheaper-ci.js` with Node. In a trusted project directory, try these commands.

```sh
cheaper-ci run --dry-run
cheaper-ci run --slots 2 --cache
cheaper-ci run -- node --version
```

The first command prints a plan without starting jobs or uploading files. The second runs the plan. The last runs a single explicit command.

1. An explicit command after `--` takes priority. Arguments are passed literally.
2. Otherwise Cheaper CI reads `cheaper-ci.yml` at the project root, or a file selected with `--file`. The [example plan](examples/standalone/cheaper-ci.yml) and [plan reference](examples/standalone/PLAN.md) cover dependencies, commands, test selection and time limits. The file has its own format, separate from GitHub Actions.
3. Without a plan, Cheaper CI looks for a root npm test script. With a root npm lockfile it first runs `npm ci --ignore-scripts --prefer-offline --no-audit --no-fund`. This may download dependencies. Explicit commands and custom plans must include any required installation steps.

Use `--root DIR` to select a different project. Each job starts with its own writable copy of the captured files, a private home and a limited environment. Steps within a job share the copy. Generated artifacts disappear at the end. A dependency controls order only. The scheduler runs independent work after failures and skips downstream jobs whose prerequisites failed.

## Spend less time waiting

- **Parallelism.** Start with `--slots 2` and compare repeated runs with one slot, the default. A single npm test job still uses just one slot. Split independent jobs in the plan to use more workers. Ready jobs with the longest remaining dependency chain go first, using previous successful local timings when available.
- **Machine load.** Add `--auto` to reduce the local slot limit when CPU, free RAM or disk space runs low. Use `cheaper-ci runner` for a resource snapshot. Without this flag, foreground runs use the configured limit. Local slots range from 0 to 32. Zero requires cloud execution.
- **Reuse.** `--cache` keeps npm downloads per project. Repeat `--cache-path .next/cache` for each local build cache. Use only disposable caches that validate their own inputs. The cache keys include project, job, plan commands, OS, architecture and Node major version. They do not include a source or lockfile hash. Existing source directories take precedence. Cache writes follow successful jobs. These options apply to standalone local jobs.
- **Test selection.** Full tests are the default. A plan can opt into a coverage map for a single `node --test` step. Unknown paths and missing evidence select the full command. Compare with `--full` regularly because old maps may miss dependencies. Keep a full run as the release gate.
- **Wait limits.** `--wait 30` allows 30 seconds for capacity when no job from this run is active. Zero fails immediately if every permitted slot is occupied. A failed job is never moved to another machine for an automatic retry.

## Inspect a run

Use `--json` for the final receipt on stdout. Receipts contain the snapshot digest, job results, executor names, timings and relative log paths. `totalMs` includes snapshot preparation and `elapsedMs` covers scheduling and execution. Compare the same tests on the same inputs with similar cache conditions. Compare total elapsed time separately from summed worker time and provider charges.

A failed command passes through its exit code. No available slot gives 75, a job timeout gives 124 and an interrupted run gives 130. Logs are limited to 4 MiB per job and can include sensitive output. Receipts, logs and optional caches remain under `~/.cheaper-ci/projects` until removed. Use `--state DIR` for an alternative private directory with mode 0700, outside the project or under its `.cheaper-ci` directory.

The standalone CLI and GitHub scale set workers coordinate through slot files under the same state directory. Configure consistent slot counts on a host. `cheaper-ci runner --pause` blocks new reservations in that directory, including cloud slots. `cheaper-ci runner --resume` allows them again. Existing jobs continue. After a hard crash, check the recorded PID and actual worker or sandbox before clearing a stale lock.

## Optional paid overflow

Remote execution is off by default. [Provider routing](PROVIDERS.md) can compare a dedicated Docker host, E2B and Modal. Use `--cloud auto --providers FILE` with an operator policy for that mode. Opting in can incur charges and sends project files to the selected destination. Review the source and provider budget first.

The following instructions cover direct [Modal Sandboxes](https://modal.com/docs/sdk/js/latest/Sandbox) execution with no provider comparison.

In a Git checkout the snapshot includes tracked files and non-ignored untracked files, including local edits. A plain directory is also supported. Git is needed to evaluate ignore rules or selection. The [snapshot filter](src/snapshot.js) excludes Git metadata, installed node modules, environment files and common credential filenames. It cannot detect secrets embedded elsewhere. Keep private inputs out of project files, plans and arguments. Jobs themselves can use the network.

Install the optional `modal` package through the default install and supply `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` to the CLI through your secret manager. The following command is a preview. Removing `--dry-run` allows real paid work.

```sh
cheaper-ci run --slots 2 --cloud modal --cloud-slots 1 --max-cloud-jobs 1 --dry-run
```

Available local slots go first. The next ready job can start on Modal immediately. `--cloud-slots` limits concurrent sandboxes and `--max-cloud-jobs` limits starts in this run. The defaults with `--cloud modal` are one slot and as many starts as configured slots. These limits do not cap dollars. Configure a separate provider budget. Check the `cheaper-ci` app in Modal after a disconnect or teardown error.

Each direct Modal job gets a temporary Linux sandbox with Node 22, two CPUs, 4096 MiB and a provider timeout. It receives a compressed snapshot of up to 200 MiB. The process runs the same argument arrays, streams output and requests termination on exit. Verify platform compatibility before mixing macOS or ARM jobs with Linux cloud workers.

## Optional GitHub Actions integration

For a dedicated host and a **fully trusted private repository**, follow the [scale set controller guide](scaleset/README.md). The controller needs to be online. Once the pool is registered, a job can request it with one line.

```yaml
runs-on: cheaper-ci
```

GitHub still manages job dependencies, logs and checks. The controller starts single-use workers for assigned jobs, preferring local capacity. GitHub jobs use the workflow's own steps and caching. The standalone plan and its test selection are separate. GitHub cloud overflow requires the Linux x64 pool configuration in the controller guide.

To generate a manual test workflow in a trusted npm checkout, use `cheaper-ci init --scale-set`. Review the generated file before enabling it. The sample targets the private repository's default branch. Other workflows targeting this pool could still run. Never expose it to untrusted edits or fork code.

After a run, execute `cheaper-ci receipt --repo OWNER/REPO --run RUN_ID --job Test` on the controller host with an Actions read token in `GH_TOKEN` or `GITHUB_TOKEN`. A completed GitHub assignment and the corresponding local worker record are both required to attribute work to the pool. The [older routing workflow](RUNNERS.md) remains available for teams that prefer a separate hosted job to choose a fallback runner.

## Verification scope

The local tests use real child processes and temporary checkouts. The GitHub, Modal, Docker and E2B integration tests simulate external calls. Validate registration, sandbox startup, receipts and cleanup in a disposable private pilot before relying on remote execution.
