import { readFileSync, appendFileSync } from 'node:fs';
import { githubRequest } from '../src/runner-api.js';
import { route } from '../src/route.js';

async function main(env) {
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const repo = payload.repository;
  if (!repo || env.GITHUB_REPOSITORY?.toLowerCase() !== repo.full_name?.toLowerCase())
    throw new Error('Mismatched repository.');
  const opts = {
    repo: repo.full_name,
    runId: Number(env.GITHUB_RUN_ID),
    attempt: Number(env.GITHUB_RUN_ATTEMPT),
    pool: env.CCI_POOL || 'linux-x64',
    key: env.CCI_KEY || 'test',
    event: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    defaultBranch: repo.default_branch,
    isPrivate: repo.private,
    headRepo: repo.full_name,
    waitSeconds: Number(env.CCI_WAIT || 20),
    defaultLabel: env.CCI_DEFAULT || 'ubuntu-latest',
    markupPercent: Number(env.CCI_MARKUP || 0),
    offers: JSON.parse(env.CCI_OFFERS || '[]'),
    durationSeconds: Number(env.CCI_DURATION || 300),
    deadlineSeconds: env.CCI_DEADLINE ? Number(env.CCI_DEADLINE) : undefined,
  };
  const token = env.CCI_RUNNERS_READ;
  const result = await route(opts, {
    request: token ? githubRequest(token, { timeout: 5000 }) : undefined,
  });
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(result.runner)) throw new Error('Unsupported runner label.');
  const fields = {
    attempt: opts.attempt,
    runner: result.runner,
    local: result.local,
    reason: result.reason,
    estimated_usd: result.estimatedUsd ?? '',
    base_usd: result.baseUsd ?? '',
    markup_usd: result.markupUsd ?? '',
  };
  appendFileSync(
    env.GITHUB_OUTPUT,
    Object.entries(fields)
      .map(([k, v]) => k + '=' + v + '\n')
      .join(''),
  );
  const description = result.local ? 'single-use local runner' : result.runner;
  console.log('Cheaper CI selected ' + description + ' (' + result.reason + ')');
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      '### Cheaper CI\n\nSelected runner `' +
        description +
        '` (' +
        result.reason +
        ').' +
        (result.estimatedUsd != null
          ? ' Estimated cloud cost $' + result.estimatedUsd.toFixed(4) + ' including modeled markup.'
          : '') +
        '\n\nSelection only. Verify the actual assignment in the job log.\n',
    );
}
// No uncontrolled input in workflow commands or API error output.
main(process.env).catch(() => {
  console.error('Cheaper CI router could not validate its configuration or event.');
  process.exitCode = 1;
});
