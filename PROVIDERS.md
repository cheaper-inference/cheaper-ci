# Choose a provider for CI overflow

When a job is ready, Cheaper CI tries to reserve a local slot. If none is free and you have explicitly enabled remote execution, it estimates each configured provider's total price and finish time. It rejects offers outside your limits, checks availability and reserves one worker. A failed or interrupted job is never automatically sent to another provider.

## See a decision offline

From the source checkout with Node.js 22+ and dependencies installed, run these commands. They perform no network probes, registrations or remote execution.

```sh
npm run route -- --html routing.html
npm run route -- --deadline 330
npm run route -- --deadline 180
npm run route -- --policy fastest
npm run route -- --worker
```

Open `routing.html` to try different deadlines, price limits and provider availability. The [example](examples/providers.json) uses **fictional rates, startup times, queues and speed factors**. Its five-minute baseline and five-cent estimate limit produce the following results.

| Deadline | Selected provider | Estimated finish | Estimated USD |
| --- | --- | ---: | ---: |
| 330 seconds | Dedicated Docker machine | 320 seconds | $0.01800 |
| 240 seconds | E2B | 214 seconds | $0.03433 |
| 180 seconds | Modal | 155 seconds | $0.04363 |
| 150 seconds | None eligible | — | — |

For the four-minute deadline, the dedicated host costs the least but would finish too late. E2B has the lower estimated total among the two remaining options. Switching to fastest selects Modal. These examples do not establish which service will be cheaper for your project.

For an installed CLI, use `cheaper-ci route --providers FILE --duration 300`. Add `--deadline 240`, `--max-usd 0.05`, `--policy fastest` or `--worker` for a what-if comparison. Use `--json` for automation or `--html FILE` for an interactive report. Exit code 3 means the preview found no eligible provider. The report includes provider IDs and pricing inputs. Keep private information out of those fields.

## Configure an operator policy

Store a reviewed JSON file **outside the project**. On Linux or macOS, use a regular file owned by your account without shared write access. Mode 0600 is recommended. A workflow plan cannot choose its own SSH host, credentials or prices. Treat providers as trusted destinations for everything in a job. Never use untrusted pull requests.

Use version 1 and one to sixteen entries under `providers`. Remove any destinations you do not intend to use. Two entries cannot share a driver target. You may configure multiple Docker hosts using distinct SSH aliases. Use one account and one configuration each for E2B and Modal.

| Field | Meaning |
| --- | --- |
| `policy` | `cheapest` by default. `fastest` minimizes estimated elapsed time. Ties favor the other metric, then file order. |
| `deadlineSeconds` | Optional positive maximum estimated time per remote job, including the configured queue. |
| `maxEstimatedUsd` | Optional maximum estimated USD per remote job. Zero permits only zero-cost offers. |

Each provider entry uses the following fields.

| Field | Meaning |
| --- | --- |
| `id` | Unique identifier of up to 48 lowercase letters, digits or hyphens. Start with a letter. `local` is reserved. |
| `driver` | `docker`, `e2b` or `modal`. Supply `sshHost` for Docker or `template` for E2B. |
| `perMinute` | Required nonnegative USD rate for the entire worker. Use your effective price or estimated incremental cost for owned hardware. |
| `slots` | Concurrent capacity per target from 1 to 32, default 1. |
| `available` | Boolean. Set to false to take an entry out of service. Defaults to true. |
| `speed` | Relative throughput versus your baseline. A value of 2 halves estimated compute time. Defaults to 1. |
| `startupSeconds` | Estimated billable setup and upload time. Defaults to 0. |
| `queueSeconds` | Estimated unbilled queue time. Defaults to 0. |
| `roundSeconds` | Positive integer billing increment. Defaults to 1 second. |

Compute time equals baseline duration divided by speed. Add startup for expected billable time, round up to a billing increment and multiply by the per-minute rate divided by 60. Finish time adds queue delay to the unrounded setup and compute time. Use recent benchmark medians and invoices to calibrate your policy. Keep storage, network, separate fees and discounts in mind when setting rates.

## Run a project

Configure each intended destination first.

- [Docker over SSH](DOCKER.md) runs a temporary container on a dedicated Linux x64 host you already manage. The host may be a bare-metal server or a VM. Provision it separately.
- [E2B](E2B.md) starts a temporary sandbox from an operator-approved Linux x64 template. It is available for standalone jobs only. Use Node.js 22.19+ on the controller.
- [Modal](EXECUTION.md#optional-paid-overflow) starts a temporary sandbox. The direct `--cloud modal` option is still available to bypass price comparison.

From a trusted project, preview each job's remote options before enabling paid work.

```sh
cheaper-ci run --cloud auto --providers "$HOME/providers.json" \
  --slots 2 --cloud-slots 1 --max-cloud-jobs 2 --dry-run
```

The preview describes what could happen **if** local capacity were exhausted. It does not inspect live slots or credentials. Remove `--dry-run` only when you intend to allow remote execution, source transfers and charges. Standalone jobs use the latest successful local timing for the same plan and job when available. Otherwise the scheduler uses `estimatedSeconds` from the [job plan](examples/standalone/PLAN.md), default 60 seconds.

- `--slots` sets local capacity. `--slots 0` requires remote execution. Add `--auto` to account for local CPU, RAM and disk headroom. The separate `--cloud auto` flag enables routing.
- `--cloud-slots` caps simultaneous remote jobs across providers. It defaults to 1. `--max-cloud-jobs` caps remote starts per run and defaults to the same number. Both include dedicated Docker workers. Allow enough starts for the whole plan when local capacity is zero.
- The [GitHub pool](scaleset/README.md) uses `providersFile` and `cloudSlots` in its operator configuration. It ranks Docker and Modal using one pool-wide duration estimate. It cannot see the job plan before assignment. The controller must remain online.
- Slot files coordinate processes using a common state directory on one controller host. Use consistent limits and the same SSH alias per host. Separate controllers cannot see each other's locks.

## Read the evidence

The scheduler checks local reservations, configured availability and target capacity. It probes Docker over SSH and checks SDK imports and credential presence for cloud sandboxes. The latter checks cannot verify authentication, remaining quota or live regional capacity. Standalone runs cache probe results for up to ten seconds. A missing key, failed probe or busy slot can change the decision before dispatch.

The `routing` record in a standalone run's JSON receipt shows the selected provider, reasons for excluding candidates and forecasts. `estimatedRemoteUsd` sums the quotes for attempted remote jobs, including failures. Actual elapsed times are recorded separately. When no remote target qualifies, the scheduler may still use local capacity. With no permitted slot, a job can exit with code 75.

**Pricing is operator supplied.** There is no live market feed, billing integration or guarantee of finish time. A price ceiling filters estimates only. A late, slow or failed job can still incur charges. Set spending controls with each provider. Review source snapshots, logs and any credentials available to workflows before enabling remote work. Test each new driver in a disposable private project first.
