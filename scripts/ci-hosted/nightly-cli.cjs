'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { installHostedCli } = require('./backend.cjs');
const { run } = require('./process.cjs');
const bin = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, 'nightly-cli-'));
installHostedCli((cmd, args, env) => run(cmd, args, { env, timeout: 60000 }), process.env, bin, bin)
  .then(() => fs.appendFileSync(process.env.GITHUB_PATH, `${bin}\n`))
  .catch(error => { console.error(error.message); process.exitCode = 1; });
