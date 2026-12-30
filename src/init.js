import { lstat, mkdir, open, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { chooseCloud } from './offers.js';
import { poolName } from './route.js';
import { workflowFile } from './runner-api.js';

const checkout = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const setupNode = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce';
const vendor = '.github/cheaper-ci';
const sources = ['src/route.js', 'src/offers.js', 'src/runner-api.js', 'routing/index.js'];

export function renderWorkflow({
  pool = 'linux-x64',
  defaultLabel = 'ubuntu-latest',
  manual = false,
} = {}) {
  poolName(pool);
  chooseCloud([], { defaultLabel });
  return `name: Cheaper CI

on:
${manual ? '' : "  push:\n    branches: ['**']\n"}  workflow_dispatch:

permissions:
  contents: read

jobs:
  route:
    name: 'Cheaper CI route [${pool}/test]'
    if: \${{ github.event.repository.private == true && !github.event.deleted && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      runner: \${{ steps.route.outputs.runner }}
      attempt: \${{ steps.route.outputs.attempt }}
    steps:
      # GitHub expression comparisons ignore case. Check exact spelling before using secrets.
      - name: Verify the default branch
        env:
          DEFAULT_BRANCH: \${{ github.event.repository.default_branch }}
        run: test "$GITHUB_REF" = "refs/heads/$DEFAULT_BRANCH"
      - uses: ${checkout}
        with:
          ref: \${{ github.sha }}
          persist-credentials: false
          sparse-checkout: /.github/cheaper-ci/
          sparse-checkout-cone-mode: false
      - uses: ${setupNode}
        with:
          node-version: '22'
          package-manager-cache: false
      - id: route
        run: node .github/cheaper-ci/routing/index.js
        env:
          CCI_RUNNERS_READ: \${{ secrets.CHEAPER_CI_READ }}
          CCI_POOL: '${pool}'
          CCI_KEY: test
          CCI_DEFAULT: '${defaultLabel}'
          CCI_WAIT: '20'
          CCI_OFFERS: \${{ vars.CHEAPER_CI_OFFERS }}
          CCI_MARKUP: \${{ vars.CHEAPER_CI_MARKUP }}
      - name: Verify route output
        env:
          ROUTED_RUNNER: \${{ steps.route.outputs.runner }}
        run: test -n "$ROUTED_RUNNER"

  test:
    name: Test
    needs: route
    if: \${{ needs.route.result == 'success' }}
    # A failed-job-only rerun may inherit a spent label from an earlier attempt.
    runs-on: \${{ needs.route.outputs.attempt == github.run_attempt && needs.route.outputs.runner || '${defaultLabel}' }}
    timeout-minutes: 30
    steps:
      - uses: ${checkout}
        with:
          persist-credentials: false
      - uses: ${setupNode}
        with:
          node-version: '22'
          package-manager-cache: false
      - run: npm ci --ignore-scripts
      - run: npm test
`;
}

export function renderScaleSetWorkflow() {
  return `name: Cheaper CI pool

on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  test:
    name: Test
    if: \${{ github.event.repository.private == true && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) }}
    runs-on: cheaper-ci
    timeout-minutes: 25
    steps:
      - name: Verify the default branch
        env:
          DEFAULT_BRANCH: \${{ github.event.repository.default_branch }}
        run: test "$GITHUB_REF" = "refs/heads/$DEFAULT_BRANCH"
      - uses: ${checkout}
        with:
          persist-credentials: false
      - uses: ${setupNode}
        with:
          node-version: '22'
          package-manager-cache: false
      - run: npm ci --ignore-scripts
      - run: npm test
`;
}

async function checkParent(path) {
  const parent = dirname(path);
  if ((await realpath(parent)) !== parent)
    throw new Error('Refusing a symlink in the workflow destination.');
}

export async function initWorkflow({
  directory = process.cwd(),
  pool = 'linux-x64',
  workflow = 'cheaper-ci.yml',
  scaleSet = false,
  manual = false,
  defaultLabel = 'ubuntu-latest',
} = {}) {
  const file = '.github/workflows/' + workflowFile(workflow);
  const yaml = scaleSet ? renderScaleSetWorkflow() : renderWorkflow({ pool, defaultLabel, manual });
  if (
    typeof directory !== 'string' ||
    !directory.trim() ||
    !(await lstat(resolve(directory))).isDirectory()
  ) {
    throw new Error('Expected a checkout directory without a symlink.');
  }
  const root = await realpath(directory);
  const files = new Map();
  const directories = ['.github', '.github/workflows'];
  if (!scaleSet) {
    directories.push(vendor, vendor + '/src', vendor + '/routing');
    files.set(vendor + '/package.json', '{"type":"module"}\n');
    for (const source of sources)
      files.set(vendor + '/' + source, await readFile(new URL('../' + source, import.meta.url)));
  }
  files.set(file, yaml); // Publish the workflow only after its complete router is available.

  const created = [];
  try {
    for (const name of directories) {
      const path = join(root, name);
      await checkParent(path);
      try {
        await mkdir(path);
        created.push({ path, dir: true });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!(await lstat(path)).isDirectory())
          throw new Error('Refusing a symlink or non-directory at ' + name);
        if (name.startsWith(vendor)) throw new Error('Refusing to overwrite existing router at ' + name);
      }
    }
    for (const [name, content] of files) {
      const path = join(root, name);
      await checkParent(path);
      const handle = await open(path, 'wx');
      created.push({ path, dir: false });
      try {
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    // Delete only files we created, and only directories that are still empty.
    for (const { path, dir } of created.reverse()) {
      await checkParent(path)
        .then(() => (dir ? rmdir(path) : unlink(path)))
        .catch(() => {});
    }
    if (error.code === 'EEXIST') throw new Error('Refusing to overwrite existing workflow at ' + file);
    throw error;
  }
  return [file, ...[...files.keys()].slice(0, -1)];
}
