import childProcess from 'node:child_process';

const concurrency = 4;

function validate(repo, workflow) {
  if (typeof repo !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error('Expected a GitHub repository in OWNER/REPO format.');
  }
  if (typeof workflow !== 'string' || !/^[\w.-]+\.ya?ml$/.test(workflow)) {
    throw new Error('Expected a workflow filename such as ci.yml or tests.yaml.');
  }
}

function id(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('GitHub returned an invalid Actions ID.');
  return value;
}

function get(endpoint, raw = false) {
  const args = ['api', '--method', 'GET'];
  if (raw) args.push('-H', 'Accept: application/vnd.github.raw+json');
  args.push(endpoint);
  const options = {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 45_000,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  };
  return new Promise((resolve, reject) => {
    childProcess.execFile('gh', args, options, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      // gh can include response bodies in its diagnostics. Never surface raw output.
      let hint =
        'Check the repository, workflow filename and token read permissions for Actions and Contents.';
      if (error.code === 'ENOENT') hint = 'Install the GitHub CLI (gh) and run gh auth login.';
      else if (error.killed) hint = 'Request timed out. Try again later.';
      else if (/rate limit|HTTP 429/i.test(stderr))
        hint = 'Rate limited. Check gh api rate_limit and retry later.';
      else if (/HTTP 401|gh auth login/i.test(stderr)) hint = 'Run gh auth login or check GH_TOKEN.';
      reject(new Error(`GitHub GET ${endpoint} failed. ${hint}`));
    });
  });
}

async function list(endpoint, key, limit = Infinity) {
  const size = Math.min(100, limit);
  const results = [];
  for (let page = 1; ; page++) {
    const separator = endpoint.includes('?') ? '&' : '?';
    const body = await get(`${endpoint}${separator}per_page=${size}&page=${page}`);
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      throw new Error(`Expected JSON from GitHub for ${key}.`);
    }
    if (!Array.isArray(data?.[key])) throw new Error(`GitHub did not return ${key}.`);
    results.push(...data[key]);
    if (data[key].length < size || results.length >= data.total_count || results.length >= limit) {
      return results.slice(0, limit);
    }
  }
}

function timing({ name, started_at, completed_at, conclusion }) {
  return { name, started_at, completed_at, conclusion };
}

// Deliberately accept one known diagnostic, never arbitrary text from a CI log.
function fallbackFile(log) {
  const marker = log.match(/^(?:\d{4}-\d\d-\d\dT[\d:.]+Z )?CHEAPER_CI_UNMAPPED=([\w./-]{1,512})\r?$/m);
  const match =
    marker ||
    log.match(
      /^\uFEFF?(?:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z )?Full suite: ([\w./-]{1,512}) belongs to no category and the import graph cannot follow it\.(?: |$)/m,
    );
  const file = match?.[1];
  if (file && file.split('/').every((part) => part && part !== '.' && part !== '..')) return file;
}

export async function getWorkflow({ repo, workflow }) {
  validate(repo, workflow);
  return get(`repos/${repo}/contents/.github/workflows/${workflow}`, true);
}

export async function fetchHistory({
  repo,
  workflow,
  limit = 50,
  planJob,
  expectRunner,
  onProgress = () => {},
}) {
  validate(repo, workflow);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200)
    throw new Error('Expected a run limit of 1–200.');
  if (
    planJob != null &&
    (typeof planJob !== 'string' || !planJob.trim() || /[\x00-\x1f\x7f]/.test(planJob))
  ) {
    throw new Error('Expected the exact name of a plan job.');
  }

  const dispatch =
    expectRunner === undefined ? null : { matchingJobs: 0, identifiedJobs: 0, unknownJobs: 0 };
  if (
    dispatch &&
    (typeof expectRunner !== 'string' || !expectRunner.trim() || /[\x00-\x1f]/.test(expectRunner))
  ) {
    throw new Error('Expected the exact registration name of one runner.');
  }
  const actions = `repos/${repo}/actions`;
  onProgress(`Reading up to ${limit} completed pull request runs for ${workflow}…`);
  const sample = await list(
    `${actions}/workflows/${workflow}/runs?event=pull_request&status=completed`,
    'workflow_runs',
    limit,
  );
  const first = sample.filter((run) => run.run_attempt === 1);
  const warnings = [];
  if (sample.length !== first.length) {
    const excluded = sample.length - first.length;
    warnings.push(
      `Excluded ${excluded} ${excluded === 1 ? 'run' : 'runs'} with reruns or unknown attempt numbers.`,
    );
  }
  let missing = 0;
  let unavailable = 0;

  async function collect(run) {
    const jobs = await list(`${actions}/runs/${id(run.id)}/attempts/1/jobs`, 'jobs');
    if (dispatch) {
      for (const job of jobs) {
        if (job.conclusion === 'skipped' || !(Date.parse(job.completed_at) > Date.parse(job.started_at)))
          continue;
        if (!job.runner_name) {
          dispatch.unknownJobs++;
          continue;
        }
        dispatch.identifiedJobs++;
        if (job.runner_name === expectRunner) dispatch.matchingJobs++;
      }
    }
    const result = {
      id: run.id,
      created_at: run.created_at,
      updated_at: run.updated_at,
      run_attempt: run.run_attempt,
      conclusion: run.conclusion,
      head_branch: run.head_branch,
      head_repository: run.head_repository && { full_name: run.head_repository.full_name },
      pull_requests: (run.pull_requests ?? []).map(({ number }) => ({ number })),
      html_url: run.html_url,
      jobs: jobs.map((job) => ({
        ...timing(job),
        labels: job.labels ?? [],
        steps: (job.steps ?? []).map(timing),
      })),
    };
    if (planJob && run.conclusion === 'success') {
      const matches = jobs.filter((job) => job.name === planJob);
      if (matches.length !== 1 || matches[0].conclusion === 'skipped') {
        missing++;
      } else {
        try {
          const fallback = fallbackFile(await get(`${actions}/jobs/${id(matches[0].id)}/logs`));
          if (fallback) result.fallback = fallback;
        } catch {
          unavailable++;
        }
      }
    }
    return result;
  }

  const runs = [];
  for (let i = 0; i < first.length; i += concurrency) {
    const batch = first.slice(i, i + concurrency);
    runs.push(...(await Promise.all(batch.map(collect))));
    onProgress(`Read jobs for ${runs.length}/${first.length} runs.`);
  }
  if (missing)
    warnings.push(
      `Plan job was missing, skipped or ambiguous in ${missing} ${missing === 1 ? 'run' : 'runs'}. Check its exact name.`,
    );
  if (unavailable)
    warnings.push(
      `Could not read the plan job log for ${unavailable} ${unavailable === 1 ? 'run' : 'runs'}. Check Actions permissions or log retention.`,
    );
  return { repo, workflow, runs, warnings, ...(dispatch ? { dispatch } : {}) };
}
