'use strict';

const { globSync } = require('node:fs');
const path = require('node:path');

// Publish only route templates from the application's own source tree. A path
// typed into the browser (including an unmatched URL) is never a telemetry label.
function rumRoutes(root, pattern) {
  return globSync(pattern, { cwd: root })
    .map((file) => file.split(path.sep).join('/').replace(/\.tsx$/, ''))
    .filter((file) => file !== '__root')
    .map((file) => '/' + file.split('/')
      .filter((part, index, parts) => index !== parts.length - 1 || !['index', 'page'].includes(part))
      .map((part) => part.startsWith('[') || part.startsWith('$') ? '[id]' : part)
      .join('/'))
    .sort()
    .join('\n');
}

function buildCommit(env) {
  const sha = env.GITHUB_SHA || env.VERCEL_GIT_COMMIT_SHA;
  return /^[0-9a-f]{40}$/i.test(sha || '') ? sha : '';
}

function nextRumEnv(appDir, env = process.env) {
  return {
    NEXT_PUBLIC_RUM_ROUTES: rumRoutes(path.join(appDir, 'app'), '**/page.tsx'),
    NEXT_PUBLIC_COMMIT_SHA: env.NEXT_PUBLIC_COMMIT_SHA || buildCommit(env),
  };
}

module.exports = { buildCommit, nextRumEnv, rumRoutes };
