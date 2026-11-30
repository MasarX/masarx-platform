'use strict';

const { readFileSync } = require('node:fs');
const { environmentSecrets, outputTail } = require('../../../scripts/ci-hosted/diagnostics.cjs');

function gradleFailureTail(log, secrets) {
  const summary = log.split(/^\* What went wrong:\r?$/m)[1]?.split(/^\* (?:Try|Exception is):/m)[0].trim();
  const lines = log.split(/\r?\n/);
  const compilerErrors = lines.filter(line => /(?:\.java:\d+: error:|^e: .*\.kt:)/.test(line));
  const causes = lines.filter(line => /^\s*Caused by:/.test(line));
  return outputTail([
    ...compilerErrors,
    summary ?? 'Gradle did not report a failure section.',
    ...causes,
  ].join('\n'), secrets, 24, 4096);
}

if (require.main === module) {
  const { RUNNER_TEMP, GITHUB_WORKSPACE, HOME } = process.env;
  const secrets = [...environmentSecrets(), RUNNER_TEMP, GITHUB_WORKSPACE, HOME];
  const log = readFileSync(process.argv[2], 'utf8');
  process.stderr.write(`${gradleFailureTail(log, secrets)}\n`);
}

module.exports = { gradleFailureTail };
