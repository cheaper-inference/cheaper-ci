const assert = require('node:assert/strict');
const os = require('node:os');
const { RUNNER_ENVIRONMENT, RUNNER_OS, RUNNER_ARCH, GITHUB_ACTIONS } = process.env;

assert.ok(Number(process.versions.node.split('.')[0]) >= 22);
if (GITHUB_ACTIONS === 'true') {
  assert.ok(['github-hosted', 'self-hosted'].includes(RUNNER_ENVIRONMENT));
  assert.ok(RUNNER_OS && RUNNER_ARCH);
}

console.log('Pilot passed on', RUNNER_ENVIRONMENT || 'local shell', os.platform(), os.arch());
