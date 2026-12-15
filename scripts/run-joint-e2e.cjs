const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');

const clientDir = path.resolve(__dirname, '..');
const serverDir = path.resolve(clientDir, process.env.AC_JOINT_SERVER_DIR || '../rc-unified-crm-extension');

function checkoutRevision(directory) {
  const git = (args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  return {
    commit: git(['rev-parse', 'HEAD']),
    dirty: Boolean(git(['status', '--porcelain'])),
  };
}

function runNode(args, cwd, env) {
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function runJoint() {
  if (!existsSync(path.join(serverDir, 'tests', 'e2e', 'support', 'jointServer.ts'))) {
    throw new Error('Select an App Connect Server checkout with the joint test launcher using AC_JOINT_SERVER_DIR.');
  }

  const env = {
    ...process.env,
    AC_JOINT_E2E: '1',
    AC_JOINT_SERVER_DIR: serverDir,
    AC_JOINT_REVISIONS: JSON.stringify({ client: checkoutRevision(clientDir), server: checkoutRevision(serverDir) }),
    E2E_HEADLESS: process.env.E2E_HEADLESS ?? '1',
    E2E_BROWSER_CHANNEL: process.env.E2E_BROWSER_CHANNEL ?? 'chromium',
  };

  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Run this entry point with npm run test:e2e:joint.');
  const serverBuild = env.AC_JOINT_DEBUG === '1' ? 'build:ts:debug' : 'build:ts';
  const serverStatus = runNode([npm, 'run', serverBuild], serverDir, env);
  if (serverStatus !== 0) return serverStatus;

  const clientStatus = runNode([npm, 'run', 'build'], clientDir, env);
  if (clientStatus !== 0) return clientStatus;

  return runNode([require.resolve('@playwright/test/cli'), 'test', ...process.argv.slice(2)], clientDir, env);
}

try {
  process.exitCode = runJoint();
} catch (error) {
  console.error(`Joint E2E: ${error.message}`);
  process.exitCode = 1;
}
