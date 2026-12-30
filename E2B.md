# E2B for standalone jobs

E2B is an optional target for `cheaper-ci run --cloud auto`. Each job gets a fresh sandbox. GitHub runner registration and JIT jobs are unsupported on this driver.

## Preview offline

Save the following as `$HOME/providers.json` outside your project, owned by you with mode `0600`. The price is **illustrative**. Replace it with your estimate for the template's CPU, memory and other costs before relying on routing decisions.

```json
{
  "version": 1,
  "policy": "cheapest",
  "providers": [
    { "id": "burst", "driver": "e2b", "template": "ci-node", "perMinute": 0.01, "slots": 1 }
  ]
}
```

```sh
cheaper-ci route --providers "$HOME/providers.json" --duration 300
```

The preview uses configured rates and estimates. It needs no key, performs no capacity checks and starts no jobs. See [provider routing](PROVIDERS.md) for limits and how to compare multiple targets.

## Enable paid execution

1. Use Node.js 22.19.0 or later on the controller with Cheaper CI's optional `e2b` dependency installed. The controller also needs `/usr/bin/tar`.
2. Pick a trusted [E2B template](https://docs.e2b.dev/template/quickstart) and replace `ci-node` with its name or ID. Cheaper CI accepts a single slug of 1–63 letters, digits, underscores or hyphens, beginning with a letter or digit. The template must provide E2B’s guest agent (`envd` 0.5.7 or later for streaming uploads), Linux x64, Node.js 22+, `/bin/bash`, `tar` with gzip support, standard Unix utilities and a writable `/tmp`. Install any extra tools your plan requires in that template. Keep credentials out of it.
3. Provide `E2B_API_KEY` in the controller environment through your secret manager. Keep it out of the repository, plan, provider JSON and command arguments.
4. Review the [snapshot and execution rules](EXECUTION.md). Only run projects whose source you can share with E2B. A job can reach external services and print data in logs.

The following command **can incur charges**. It allows one remote job if the local scheduler needs overflow. E2B bills your account directly.

```sh
cheaper-ci run --cloud auto --providers "$HOME/providers.json" --cloud-slots 1 --max-cloud-jobs 1
```

## What runs remotely

Cheaper CI checks the compressed snapshot against a 200 MiB limit before requesting a sandbox. It verifies the template, [uploads](https://docs.e2b.dev/quickstart/upload-download-files) the archive and runs steps in order under `/tmp/cheaper-ci-job`. Each argument is passed literally. Only the plan's environment and `CI=true` are added to the template environment. Stdout and stderr stream back as text. The first failing step stops the job.

The [sandbox lifetime](https://docs.e2b.dev/sandbox) uses the plan's `timeoutSeconds`, including remote preparation and upload. Keep it within your E2B account's session limits. The controller requests authenticated sandbox URLs, disables auto-resume and kills the sandbox after success, failure or cancellation. Cancellation while allocating waits for the bounded create request so the controller can clean up the returned sandbox. A lost response can leave a sandbox running until its timeout. If creation or teardown is uncertain, check your E2B dashboard before retrying.
