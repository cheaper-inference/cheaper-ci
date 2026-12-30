# Run a local project

This folder contains a dependency-free checkout example. With Cheaper CI installed, run `cheaper-ci run` from this directory. The project needs Node.js 22 or later. It uses no registry, GitHub account or cloud job.

The [plan](cheaper-ci.yml) checks syntax, runs the totals tests and runs an independent smoke test. Checkout runs after both test jobs pass. On a first run with one slot, syntax gets priority because its downstream chain takes longer according to the sample estimates. With two slots, syntax and smoke can start together. Times in this example illustrate ordering.

## Define jobs

Place `cheaper-ci.yml` at the project root. Version 1 supports up to 256 jobs. Use short job IDs starting with a letter, followed by letters, numbers, underscores or hyphens.

| Field | Meaning |
| --- | --- |
| `steps` | Required nonempty list of argument arrays. Each array starts with the executable. Quote numeric or Boolean arguments. Steps run in order in the same job workspace. No shell expansion. |
| `needs` | List of job IDs that must succeed first. Jobs have separate workspaces. Put steps that share generated files in one job. |
| `estimatedSeconds` | Positive expected duration, up to one day. Defaults to 60 seconds. A positive observed duration takes priority when available. |
| `timeoutSeconds` | Integer execution limit from 1 to 86400. Defaults to 600. |
| `env` | Optional string values for nonsecret settings. The parser rejects reserved runtime and credential variables. |
| `selection` | Optional Node test filtering as described below. |

Run only trusted projects. Argument arrays still allow executables and project scripts to access the machine. Keep secrets out of plans and command arguments.

An explicit command takes priority over any plan. Without a plan, Cheaper CI can use a root `package.json` test script. If a root `package-lock.json` or `npm-shrinkwrap.json` exists, it first runs `npm ci --ignore-scripts --prefer-offline --no-audit --no-fund`, which may download packages. Custom plans and explicit commands get no automatic install step. Specify any install steps each independent job requires.

## Select tests with a local coverage map

Full tests are the default. In a Git project, opt in only after comparing proposed subsets against full runs. This sample shows a separate project with two standard Node test files.

```yaml
version: 1
jobs:
  unit:
    steps: [[node, --test]]
    selection:
      input: selection.json
      base: HEAD
```

Track the plan and `selection.json` in the repository before comparing changes.

```json
{
  "files": ["test/cart.test.js", "test/search.test.js"],
  "coverage": {
    "byTest": {
      "test/cart.test.js": ["src/cart.js", "assets/cart.svg"],
      "test/search.test.js": ["src/search.js"]
    },
    "alwaysFull": ["scripts/setup.js"]
  }
}
```

Cheaper CI compares the working tree with the local `base` commit (default `HEAD`), including non-ignored untracked files. Use a local base commit containing the approved plan and coverage if you want to include committed changes. If the input also contains `changed`, it must match that comparison.

The selector checks the test inventory, includes directly changed tests and appends selected file names as separate arguments only for a single `[node, --test]` step. An empty diff, unavailable Git base, new test, changed plan or evidence, ambiguous inventory, unrecognized file or damaged coverage keeps the full command. Invalid job definitions stop the plan before execution.

Coverage cannot detect a stale dependency relationship when the inventory still matches. Use `cheaper-ci run --full` to bypass selection for verification and refresh the map regularly.
