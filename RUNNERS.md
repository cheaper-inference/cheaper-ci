# Cheaper CI hosted routing pilot

This guide uses a separate GitHub-hosted routing job. For the single-label integration, see the [scale set controller guide](scaleset/README.md). For standalone checks, see [local execution](EXECUTION.md).

The aim of a first pilot is to verify two completed jobs. One should land on your dedicated machine and the other should use the cloud while the controller is paused. Compare elapsed time and total billed minutes, including the hosted routing job.

## Choose a machine and repository

Use a dedicated, non-root account on Linux or macOS with Node.js 22+, Bash, Git, tar and the [GitHub runner prerequisites](https://github.com/actions/runner/blob/main/docs/start/envlinux.md). The pools are `linux-x64`, `linux-arm64`, `darwin-x64` and `darwin-arm64`. WSL2 reports its Linux environment. Native Windows is unsupported.

**Only use a private GitHub.com repository where you trust every writer, workflow, dependency and action.** Start with a throwaway private repo, a clean host and one slot. Use a protected default branch. Avoid deployment secrets, personal files, cloud credentials and access to internal services. Other workflows in the repository may be able to target a registered runner. Neither labels nor a fresh workspace isolate your host. A native job can access files, processes and networks available to the worker account. See [GitHub's runner security guidance](https://docs.github.com/en/actions/reference/security/secure-use).

## Set up a manual test

Install the local package with `npm install -g ./cheaper-ci-0.4.0.tgz`, or run `npm ci --ignore-scripts` in the source checkout and substitute `node bin/cheaper-ci.js` for `cheaper-ci`.

1. Run `cheaper-ci runner --slots 1` on the host. This only measures capacity. Note the pool and the reason if no slot is available.
2. If you have the pilot ZIP, its mini project already includes a manual workflow for **linux-x64**. Extract all files including the hidden `.github` folder. For a different pool, change both the routing job name and `CCI_POOL` in the workflow to match the host. Keep the test key unchanged.
3. Alternatively, generate a separate workflow in a private npm project with a root lockfile. Use the pool measured in step 1.

```sh
cheaper-ci init --manual --directory /path/to/checkout --pool linux-x64 --default ubuntu-latest
```

Review the new `.github/workflows/cheaper-ci.yml` and `.github/cheaper-ci/` files and add them to the private default branch. The router is bundled and needs no npm download. The downstream job runs `npm ci --ignore-scripts` followed by `npm test`. Adjust those steps for the project. Ensure the workload supports the OS and architecture of both routes. Omit `--manual` to include default-branch pushes. Existing workflows stay in place, so a second test workflow can duplicate work. The generator refuses to overwrite existing files.

## Supply separate credentials

Scope each credential to the single pilot repository. Keep tokens in a secret manager. Do not put a token in the CLI arguments or in the checkout.

| Location | Credential | Fine-grained repository access |
|---|---|---|
| Dedicated host environment | `CHEAPER_CI_TOKEN` | Actions read and Administration write for one-job runner creation and removal |
| GitHub Actions repository secret | `CHEAPER_CI_READ` | Administration read for the hosted router to look up waiting workers |
| Workstation running receipts | `GH_TOKEN` or `GITHUB_TOKEN` | Actions read |

Keep the write token off GitHub Actions. The host makes outbound connections only. The router falls back to cloud if the read secret is absent or the lookup fails. A missing secret can still leave an unused local worker until cleanup. Check your organization's policies and the [GitHub runner API permissions](https://docs.github.com/en/rest/actions/self-hosted-runners).

```sh
cheaper-ci runner --repo OWNER/REPO --check
cheaper-ci runner --repo OWNER/REPO --slots 1 --start --trust-private
```

The first command uses the host token or `GH_TOKEN` and performs GET requests only. Exit code 3 means at least one read check failed. An HTTP 404 can indicate insufficient access. Passing does not verify write access, workflow contents, the separate secret or available capacity. The second command runs in the foreground, requires the host token and verifies that the repository is private and the workflow is active. It caches [GitHub's official runner](https://github.com/actions/runner/releases/tag/v2.339.1) after verifying the release archive's SHA-256. Use `runner --install` to do just the download and verification.

## Prove both paths

1. In GitHub Actions, run **Cheaper CI** on the default branch. Watch for a registration in the controller log. The routing job waits up to 20 seconds for a matching online, idle worker. A successful decision gives one downstream job a unique label. A slow start, unavailable capacity or missing permissions can produce a cloud job.
2. After **Test** completes, use its workflow run ID from the URL. Use the same pool as the workflow, even from another computer.

```sh
cheaper-ci receipt --repo OWNER/REPO --run 12345 --attempt 1 --pool linux-x64 --job Test
```

3. Confirm `verified` is true, `route` is `local` and the test conclusion is successful. The receipt looks up the completed assignment independently. It returns exit code 3 for missing, incomplete or ambiguous evidence. A verified assignment can still have a failed test.
4. From another terminal on the same host run `cheaper-ci runner --pause`. Wait for the controller to report paused with zero active workers. Run the workflow again and check the new ID. Expect a cloud receipt. Use `cheaper-ci runner --resume` to admit work again.

**Fallback happens before dispatch.** If a machine disappears after selection, a job can remain queued or fail. Check the job log and any side effects before cancelling or rerunning. A rerun of only failed jobs defaults to the hosted label when it inherits a previous attempt's route. A full rerun makes a fresh decision. The controller never automatically repeats an assigned job.

## Cloud pricing

Use only compatible hosted labels already available to the repository. The cloud selector chooses among configured labels. It does not provision compute, discover provider availability, bill customers or collect a margin. Empty or all-disabled offers use the default label without pricing. Invalid settings fail validation.

```sh
cheaper-ci quote --offers examples/offers.json --duration 300 --markup 15
cheaper-ci quote --offers examples/offers.json --duration 300 --deadline 240 --markup 15
```

The sample rates and speed multipliers are fictional. Put the JSON array in the repository variable `CHEAPER_CI_OFFERS` and the optional percentage in `CHEAPER_CI_MARKUP`. Set `CCI_DURATION` and `CCI_DEADLINE` on the routing step in seconds. The defaults are 300 seconds and no deadline. Each offer has a unique label and a USD `perMinute` rate. Optional fields are `provider`, `roundSeconds` (60), `speed` (1), `queueSeconds` (0) and `available` (true).

Runtime is reference duration divided by speed. Queue time counts toward the cloud deadline only. The selector rounds runtime up to a billing increment, applies percentage markup to base cost, then chooses the cheapest offer within the deadline. If none qualify it chooses the fastest available offer. The deadline excludes the routing step and is an estimate.

Pass the same `--offers` and `--markup` to `receipt` for a cost estimate based on observed runtime. A 15% markup on $0.0300 is $0.0045, for a total of $0.0345. Provider identity depends on your configured labels. Receipts exclude the routing job, credits, taxes, storage and local costs. A hosted decision for every short job can consume more than it saves. Compare actual invoices and time to green before scaling.

## Operating limits

- The default is up to six slots, with two CPUs, 4096 MiB memory and 10240 MiB disk budgeted per slot. Adjust via `--slots`, `--cpus`, `--memory` and `--disk`. The host keeps one CPU, 2048 MiB RAM and 5120 MiB disk in reserve. These are admission checks only. They impose no runtime limits.
- `--idle 300` requires five minutes of user inactivity. macOS and local Linux X11 with xprintidle can provide this signal. When unavailable, including on WSL2, an idle requirement blocks all new jobs. Running jobs continue.
- Use one controller per host and repository. It polls roughly every seven seconds, considers up to five in-progress runs per poll and skips incomplete job listings beyond 100 jobs. A busy repository may overflow. Only private default-branch pushes and manual runs qualify. Pull requests are excluded. Keep one uniquely named routing job per downstream job, with no shared matrix label.
- The private state directory defaults to `~/.cheaper-ci` and must have mode 0700. Use the same `--state DIR` for pause, resume and start. Set `--group` if your approved runner group ID differs from 1. `--workflow` takes the exact filename.
- The controller checks idle registrations after three minutes and retries failed cleanup. Pause and wait for zero active workers before Ctrl-C. SIGINT or SIGTERM stops workers and may interrupt jobs. After a crash, check for live processes, stale registrations, job directories and `running.pid` before restarting. Revoke pilot tokens and remove the pilot workflow when finished.
