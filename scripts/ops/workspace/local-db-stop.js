#!/usr/bin/env node
/* eslint-disable no-console */
const { computeWorkspaceId } = require('./id');
const { localDbTarget, ownedLocalDbId, runDocker } = require('./local-db-container');

(function main() {
  try {
    const workspace = process.env.WORKSPACE_NAME || computeWorkspaceId();
    const id = ownedLocalDbId(localDbTarget(workspace));
    if (!id) return;
    runDocker(['stop', id]);
    runDocker(['rm', '-v', id]);
  } catch (error) {
    console.error(`[workspace/local-db-stop] ${error.message}`);
    process.exitCode = 1;
  }
})();
