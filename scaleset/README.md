# Cheaper CI scale set controller

One job label, `runs-on: cheaper-ci`, sends work to a pool for one private GitHub.com repository. The controller uses GitHub's [official Scale Set Client v0.5.0](https://github.com/actions/scaleset/tree/v0.5.0) (public preview). GitHub handles scheduling, logs and check results. There is no hosted routing job.

**Only use this with a repository you trust in full.** Any job targeting the label can run, including pull requests and jobs on other branches. The controller checks repository visibility. It cannot establish the origin of a workflow. A native job can access its host account and network. A fresh working directory and single-use registration do not isolate it. Use a dedicated non-root account on a disposable host with no personal data or unrelated credentials. Protect workflow changes and trust the actions, dependencies and scripts they execute. See [GitHub's guidance for self-hosted runners](https://docs.github.com/en/actions/reference/security/secure-use).

## Build and test

Use a trusted checkout of Cheaper CI on Linux or macOS, with Node.js 22+ and Go 1.27.3+. Run these commands from the project root.

```sh
npm ci --ignore-scripts
mkdir -p .cheaper-ci
(cd scaleset && go mod verify && go test -race ./... && go build -o ../.cheaper-ci/cheaper-ci-scaleset .)
```

Tests use an in-memory GitHub service and temporary worker processes. They do not register a scale set, start a real runner or incur cloud charges.

## Start a local pool

1. Create an operator-owned file at `$HOME/cheaper-ci-pool.json` outside workflow checkouts, with mode `0600`. Replace `OWNER/REPO` throughout and match `platform` to this machine (`linux-x64`, `linux-arm64`, `darwin-x64` or `darwin-arm64`).

   ```json
   {
     "repo": "OWNER/REPO",
     "platform": "linux-x64",
     "localSlots": 1,
     "cloudSlots": 0,
     "timeoutSeconds": 1800
   }
   ```

2. Use a secret manager to inject `CHEAPER_CI_TOKEN` into the controller. Scope a fine-grained personal access token to that repository with [Administration read and write](https://docs.github.com/en/actions/how-tos/manage-runners/use-actions-runner-controller/authenticate-to-the-api) and metadata read access. Keep the token out of workflow files, command arguments and the pool configuration.
3. Run the controller. This creates the repository scale set and can start eligible queued jobs immediately.

   ```sh
   export CHEAPER_CI_POOL_CONFIG="$HOME/cheaper-ci-pool.json"
   ./.cheaper-ci/cheaper-ci-scaleset --repo OWNER/REPO --max 1 --trust-private -- node bin/cheaper-ci.js
   ```

   `CHEAPER_CI_REPO` can supply `--repo`. The hard concurrency limit `--max` accepts 1–64 and defaults to 6. Keep the controller online. Run one instance per repository and reserve the `cheaper-ci` label exclusively for this pool. The controller refuses to take over an existing scale set.

4. Use this manual smoke test in the target repository's `.github/workflows/cheaper-ci-smoke.yml`. Dispatch it from Actions and check the runner name and job output.

   ```yaml
   name: Cheaper CI smoke
   on: workflow_dispatch
   permissions: {}
   jobs:
     smoke:
       name: Test
       runs-on: cheaper-ci
       timeout-minutes: 5
       steps:
         - run: echo "Hello from $RUNNER_OS $RUNNER_ARCH"
   ```

## Optional remote workers

Remote workers are off by default and require `linux-x64`. Setting `cloudSlots` above zero without a `providersFile` enables paid Modal Sandboxes. For Modal, install the optional `modal` dependency and inject `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` into the controller. Set `localSlots` to zero for a remote-only pool.

To choose between a dedicated Docker host over SSH and Modal, follow the [provider configuration guide](../PROVIDERS.md). Put the policy in an operator-owned file outside workflow checkouts and use its absolute path in the pool file. This example allows one local and one remote job at once when launched with `--max 2`.

```json
{
  "repo": "OWNER/REPO",
  "platform": "linux-x64",
  "localSlots": 1,
  "cloudSlots": 1,
  "providersFile": "/home/ci/providers.json",
  "estimatedSeconds": 300,
  "timeoutSeconds": 1800
}
```

The pool uses spare local capacity first. If local slots are full or host headroom is low, it ranks eligible remote workers using the configured policy and a positive `estimatedSeconds` value (default 300). E2B is excluded from GitHub worker selection. `timeoutSeconds` independently limits each worker. Set provider spending controls separately because total spend grows with job count.

For Docker, configure the SSH host alias and an explicit dedicated `IdentityFile` in the service account's `~/.ssh/config`. Verify the host key and provision `known_hosts` in advance. The controller passes `HOME` to its backend and omits `SSH_AUTH_SOCK`, so SSH agent credentials are unavailable. Protect that account and its keys from untrusted work.

Run `node bin/cheaper-ci.js receipt --repo OWNER/REPO --run RUN_ID --job Test` on the controller host. A matched remote assignment under a policy includes the driver, operator-defined `providerId`, `decisionReason`, `estimatedSeconds` and `estimatedUsd`. These estimates describe the decision before launch. The separate `seconds` field comes from GitHub's completed job. Verify charges against provider invoices.

## Capacity and shutdown

- Each poll advertises active workers plus free capacity, capped by `--max`. The controller uses GitHub's total assigned job count, including running jobs, to request just-in-time (JIT) registrations. It starts no workers for an empty queue or zero free slots. Host headroom, pause state and shared slot leases can reduce capacity.
- The controller must be running and connected for cloud overflow. A running job cannot migrate after a host failure. With no free capacity, new jobs wait for the pool. There is no automatic fallback to GitHub-hosted machines.
- Pause new work with `node bin/cheaper-ci.js runner --pause`. Let active jobs finish before sending SIGTERM or Ctrl-C. Resume with `node bin/cheaper-ci.js runner --resume`. Polling can delay capacity changes. Shutdown interrupts remaining workers, attempts runner removals, closes the session and deletes the scale set it created.
- A failed capacity probe pauses admissions. Worker start or process failures trigger backoff. Three consecutive failures or an unconfirmed runner removal halt admissions and stop the listener once workers drain. Avoid automatic restart loops. After a crash, inspect GitHub Actions runner settings, remote containers, Modal sandboxes and `~/.cheaper-ci/slots` before restarting. Check ownership and liveness before removing stale resources.

## Backend contract

The trusted command after `--` receives one additional argument and one JSON object on stdin per invocation. It inherits only `PATH`, `HOME`, `CHEAPER_CI_POOL_CONFIG` and the two optional Modal variables. The GitHub administration token stays in the controller.

- `pool-capacity` reads `{"repo":"OWNER/REPO","active":0,"max":1}` and prints `{"available":1}` for one additional free slot. Invalid output or a timeout prevents provisioning.
- `pool-worker` receives the same fields plus `name` and the secret `jitConfig` via stdin. It must recheck and reserve a slot, supervise a single-use runner until exit and release its lease. It should clean up on SIGTERM within 30 seconds. The controller discards worker output and reports fixed diagnostics to keep credentials out of logs.
