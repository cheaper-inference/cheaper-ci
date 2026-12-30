# Run overflow jobs on a Docker host over SSH

Use an existing dedicated Linux x86_64 machine as a remote slot for `cheaper-ci run` or a GitHub scale set. Cheaper CI connects through [Docker's SSH transport](https://docs.docker.com/engine/security/protect-access/). Leave the Docker daemon off the public network.

**Only run trusted jobs on a host dedicated to CI.** Access to a standard Docker daemon effectively grants root access. Trust the operator with the source snapshot, job output and any credentials available to the workflow. Jobs can access the network. Keep untrusted forks and production workloads off this host.

## Prepare the machines

1. Install Docker Engine and the Docker CLI on the remote machine. Its SSH account must be able to use the daemon without a password prompt. Allow 2 CPUs, 4 GiB of RAM and 512 processes per slot. Pre-pull the images you use on the remote host to avoid cold starts. These are mutable registry tags.

   ```sh
   docker pull node:22-bookworm
   docker pull ghcr.io/actions/actions-runner:2.339.1
   ```

2. On the controller, install the Docker CLI in `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin` or `$HOME/.docker/bin`. The controller also needs `/usr/bin/ssh`, `/usr/bin/tar` and permission to execute a private SSH wrapper under `/tmp`. It doesn't need a local Docker daemon.

3. Verify the server's host key using a separate trusted channel and provision it in the controller account's `~/.ssh/known_hosts`. Configure a simple alias in `~/.ssh/config`. Put the user, port and key there. The scale set controller runs without an SSH agent, so the configured identity must work noninteractively.

   ```sshconfig
   Host linux-box
       HostName ci01.example.com
       User ci-runner
       IdentityFile ~/.ssh/ci_docker
       IdentitiesOnly yes
       BatchMode yes
       StrictHostKeyChecking yes
       ForwardAgent no
   ```

4. From the controller account, verify that the Docker server reports `linux/amd64` or `linux/x86_64`.

   ```sh
   docker -H ssh://linux-box version --format '{{.Server.Os}}/{{.Server.Arch}}'
   ```

## Configure a slot

Save this [provider policy](PROVIDERS.md) in an operator-owned file at `$HOME/providers.json` outside the checkout with permissions `0600`. Use a hostname or SSH alias for `sshHost`. The example USD rate per minute is an estimate for routing. Replace it with your own cost.

```json
{
  "version": 1,
  "policy": "cheapest",
  "providers": [
    {"id": "reserve", "driver": "docker", "sshHost": "linux-box", "perMinute": 0.003, "slots": 1}
  ]
}
```

For a remote smoke test, run this in a small trusted project. Even this command sends the project snapshot to the remote host. Review the files first. The snapshot excludes common secret filenames but cannot detect credentials embedded in other files.

```sh
cheaper-ci run --slots 0 --cloud auto --providers "$HOME/providers.json" --cloud-slots 1 --max-cloud-jobs 1 -- node --version
```

For local execution with up to one remote overflow job, run the [project plan](EXECUTION.md) with a local slot enabled.

```sh
cheaper-ci run --cloud auto --providers "$HOME/providers.json" --cloud-slots 1 --max-cloud-jobs 1
```

For a [GitHub scale set](scaleset/README.md), set `platform` to `linux-x64`, `cloudSlots` to 1 and `providersFile` to the absolute path of the same policy in the operator's pool configuration. Use `localSlots` of 0 for a remote-only pool.

## Execution and cleanup

The read-only probe checks SSH access and the Docker server platform with a 4.5-second timeout. A passing check doesn't guarantee available capacity or images. The controller enforces strict host key checking and disables SSH forwarding.

Each job gets one disposable container running as `node` or `runner` with Linux capabilities dropped. There are no host mounts, Docker socket, privileged services or persistent remote caches. Project jobs accept up to 200 MiB of compressed source. They receive the snapshot and step arguments over stdin and stream stdout and stderr back. GitHub workers receive a single-use configuration over stdin and report job logs through Actions.

The controller attempts removal on completion, cancellation or timeout. A separate container lifetime limit and Docker auto-removal also apply if the controller disconnects. If cleanup cannot be confirmed, inspect the reported `cheaper-ci-<uuid>` container on the selected host before retrying. Remove only that container if it is still present.
