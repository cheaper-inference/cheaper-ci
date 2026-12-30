import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { inspectWorkflow } from './workflow.js';

// Keep workflow text off the process command line. Never relay response bodies
// or gh diagnostics, which may contain private data even on a failed request.
function api(endpoint, body) {
  const args = body
    ? ['api', '--method', 'POST', '--input', '-', '-H', 'Content-Type: application/json', endpoint]
    : ['api', '--method', 'GET', endpoint];
  const options = {
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    maxBuffer: 16 * 1024 * 1024,
    timeout: 45_000,
  };
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('GitHub API request failed.'));
    const child = childProcess.execFile('gh', args, options, (error, stdout) => {
      if (error) return fail();
      try {
        resolve(JSON.parse(stdout));
      } catch {
        fail();
      }
    });
    if (body) {
      child.stdin.on('error', fail);
      child.stdin.end(JSON.stringify(body));
    }
  });
}

function sha(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) throw new Error('Invalid Git object ID.');
  return value;
}

// Walk only this path on the pinned commit. Reject symlinks and preserve file mode.
async function pinnedFile(root, tree, workflow) {
  let entry;
  for (const name of ['.github', 'workflows', workflow]) {
    const result = await api(`${root}/git/trees/${tree}`);
    entry = result.tree.find((item) => item.path === name);
    if (entry?.type !== (name === workflow ? 'blob' : 'tree')) throw new Error('Unexpected Git entry.');
    tree = sha(entry.sha);
  }
  if (!['100644', '100755'].includes(entry.mode)) throw new Error('Unexpected file mode.');
  const blob = await api(`${root}/git/blobs/${tree}`);
  if (blob.encoding !== 'base64' || typeof blob.content !== 'string')
    throw new Error('Unexpected Git blob.');
  return { bytes: Buffer.from(blob.content, 'base64'), mode: entry.mode };
}

export async function openDraft({ repo, workflow, source, updatedSource, changes }) {
  if (
    typeof repo !== 'string' ||
    !/^[\w-]+\/[\w.-]+$/.test(repo) ||
    /\/\.{1,2}$/.test(repo) ||
    typeof workflow !== 'string' ||
    !/^[\w][\w.-]*\.ya?ml$/.test(workflow)
  ) {
    throw new Error('Expected OWNER/REPO and a workflow filename such as ci.yml.');
  }
  // Even direct callers can only publish the patch approved by the workflow inspector.
  let proposal;
  try {
    proposal = inspectWorkflow(source, workflow);
  } catch {
    /* invalid workflow */
  }
  if (
    !proposal?.updatedSource ||
    proposal.updatedSource !== updatedSource ||
    !isDeepStrictEqual(proposal.changes, changes)
  ) {
    throw new Error(
      'No matching automatic workflow patch. Run the live audit again and review the changes.',
    );
  }

  const root = `repos/${repo}`;
  const path = `.github/workflows/${workflow}`;
  const key = createHash('sha256')
    .update(path)
    .update('\0')
    .update(updatedSource)
    .digest('hex')
    .slice(0, 16);
  const branch = `cheaper-ci/${workflow.replace(/\W+/g, '-').slice(0, 48)}-${key}`;
  const ref = `refs/heads/${branch}`;
  let base, head, tree, file, refs;
  try {
    const repository = await api(root);
    base = repository.default_branch;
    if (repository.full_name.toLowerCase() !== repo.toLowerCase() || !base || base === branch) {
      throw new Error('Unexpected default branch or repository.');
    }
    const current = await api(`${root}/branches/${encodeURIComponent(base)}`);
    if (current.name !== base) throw new Error('Unexpected branch.');
    head = sha(current.commit.sha);
    tree = sha(current.commit.commit.tree.sha);
    file = await pinnedFile(root, tree, workflow);
    refs = await api(`${root}/git/matching-refs/heads/${branch}`);
    if (!Array.isArray(refs)) throw new Error('Unexpected references.');
  } catch {
    throw new Error(
      'Could not verify the default branch and workflow. Check gh authentication, repository access and the workflow path.',
    );
  }
  if (!file.bytes.equals(Buffer.from(source))) {
    throw new Error(
      'The default-branch workflow changed since the audit. Run the audit again before opening a draft.',
    );
  }
  if (refs.some((item) => item.ref === ref)) {
    throw new Error(
      `Branch ${branch} already exists. Review its pull request or open a draft manually from that branch.`,
    );
  }

  const title = `Optimize CI in ${workflow}`;
  let commit;
  try {
    const next = await api(`${root}/git/trees`, {
      base_tree: tree,
      tree: [{ path, type: 'blob', mode: file.mode, content: updatedSource }],
    });
    commit = sha(
      (
        await api(`${root}/git/commits`, {
          message: title,
          tree: sha(next.sha),
          parents: [head],
        })
      ).sha,
    );
  } catch {
    throw new Error(
      'Could not prepare the workflow commit. Verify Contents and Workflows write access. No branch was created.',
    );
  }
  try {
    const created = await api(`${root}/git/refs`, { ref, sha: commit });
    if (created.ref !== ref || created.object?.sha !== commit) throw new Error('Unexpected Git ref.');
  } catch {
    throw new Error(
      `Could not confirm creation of ${branch}. Check for an existing branch, branch rules and Workflows write access before retrying.`,
    );
  }

  try {
    const result = await api(`${root}/pulls`, {
      title,
      head: branch,
      base,
      draft: true,
      body: [
        'Cheaper CI proposes these workflow changes for review.',
        '',
        ...proposal.changes.map((change) => `- ${change}`),
        '',
        'Check any cache settings against the lockfile location and confirm any cancelled jobs can stop safely.',
        'Compare elapsed time, runner minutes and test results with recent runs before merging.',
      ].join('\n'),
    });
    const url = new URL(result.html_url);
    if (
      !result.draft ||
      !Number.isSafeInteger(result.number) ||
      url.protocol !== 'https:' ||
      url.pathname.toLowerCase() !== `/${repo.toLowerCase()}/pull/${result.number}`
    ) {
      throw new Error('Unexpected pull request.');
    }
    return url.href;
  } catch {
    throw new Error(
      `Branch ${branch} was created. Check for an existing draft, then open one manually if needed. Verify Pull requests write access and draft support.`,
    );
  }
}
