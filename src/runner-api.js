// Keep the GitHub API origin fixed. Never include credentials or response bodies in errors.
export function repository(value) {
  if (
    typeof value !== 'string' ||
    !/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(value) ||
    /\/\.{1,2}$/.test(value)
  )
    throw new Error('Expected a GitHub OWNER/REPO.');
  return value;
}

export function workflowFile(value) {
  if (typeof value !== 'string' || !/^[\w][\w.-]*\.ya?ml$/.test(value))
    throw new Error('Expected workflow filename, e.g. cheaper-ci.yml.');
  return value;
}

export function githubRequest(token, { timeout = 12000, fetchImpl = fetch } = {}) {
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token))
    throw new Error('Missing or invalid GitHub token.');
  return async (method, path, body, timeoutMs = timeout) => {
    if (
      !['POST', 'GET', 'DELETE'].includes(method) ||
      !/^\/repos\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:\/|$)/.test(path) ||
      path.includes('/../') ||
      path.includes('\\')
    )
      throw new Error('Unexpected repository endpoint.');
    let response;
    try {
      response = await fetchImpl('https://api.github.com' + path, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(Math.min(timeout, timeoutMs)),
        headers: {
          'User-Agent': 'cheaper-ci',
          'X-GitHub-Api-Version': '2022-11-28',
          Accept: 'application/vnd.github+json',
          Authorization: 'Bearer ' + token,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new Error('GitHub request failed or timed out.');
    }
    if (!response.ok) {
      const error = new Error(
        'GitHub returned HTTP ' +
          response.status +
          '. Check token access, API limits and repository settings.',
      );
      error.status = response.status;
      const retry = Number(response.headers?.get('retry-after'));
      if (retry > 0 && retry < 86400) error.retryAfter = retry;
      throw error;
    }
    if (response.status === 204) return;
    try {
      return await response.json();
    } catch {
      throw new Error('Invalid GitHub response.');
    }
  };
}
