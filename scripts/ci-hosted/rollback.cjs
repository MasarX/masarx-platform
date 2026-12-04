'use strict';
const { assessFile } = require('./pgtap-exceptions.cjs');

const rollbackDir = 'supabase/rollback';
const containerDir = '/tmp/hosted-rollback';
const suites = [
  {
    migration: '20261030001000_webhook_inbox_followup_readback_v1.sql',
    inverse: 'webhook_inbox_followup_inverse_v1.sql',
  },
  {
    migration: '20261114121000_marketplace_participant_review_readback_v1.sql',
    inverse: 'marketplace_participant_review_readback_inverse_v1.sql',
    refusal: 'marketplace_participant_review_readback_refusal_v1.sql',
    cases: {
      snapshot: 'Additive marketplace review snapshot integrity mismatch',
      baseline: 'Frozen executor epoch changed; additive inverse refused',
      registry: 'Registry changed after marketplace review installation; reconcile before inverse',
      view: 'Marketplace review view changed after installation',
      function: 'Marketplace review function dependency changed: api.ui_get_resource_v1(text,uuid)',
      policy: 'Marketplace review base dependency RLS/ACL changed: marketplace_participant_requests',
      acl: 'Marketplace review view changed after installation',
    },
  },
];

const inverseCheck = suite => 'rollback:' + suite.inverse;
const refusalCheck = (suite, name) => 'rollback:' + suite.refusal + ':' + name;
const rollbackFiles = suites.flatMap(({ inverse, refusal }) => refusal ? [inverse, refusal] : [inverse])
  .map(file => rollbackDir + '/tests/' + file);
const rollbackChecks = suites.flatMap(suite =>
  [...Object.keys(suite.cases ?? {}).map(name => refusalCheck(suite, name)), inverseCheck(suite)]);

function rollbackBatches(files) {
  let start = 0;
  const batches = suites.map(suite => {
    const end = files.indexOf(suite.migration) + 1;
    if (end <= start) throw new Error('Missing or out-of-order rollback boundary: ' + suite.migration);
    const batch = { files: files.slice(start, end), suite, end };
    start = end;
    return batch;
  });
  if (start < files.length) batches.push({ files: files.slice(start) });
  return batches;
}

function expectedRefusal(failure, migration, message) {
  if (failure?.exitCode !== 3 || failure.timeout || typeof failure.output !== 'string') return false;
  return failure.output.split(/\r?\n/).some(line => {
    const error = /^psql:.*\/([^/]+):\d+: ERROR:\s+P0001: (.+)$/.exec(line);
    return error?.[1] === migration && error[2] === message;
  });
}

async function runRollbackSuite(suite, versions, psql, timed) {
  const history = await psql('-c', 'SELECT version FROM supabase_migrations.schema_migrations ORDER BY version');
  if (history.trim() !== versions.join('\n')) throw new Error('Incorrect migration history at rollback boundary: ' + suite.migration);

  // Each failed psql process closes its transaction before the next case or the committed inverse.
  for (const [name, message] of Object.entries(suite.cases ?? {})) {
    await timed(refusalCheck(suite, name), async () => {
      try {
        await psql('-v', 'tamper_case=' + name, '-f', containerDir + '/tests/' + suite.refusal);
      } catch (error) {
        if (expectedRefusal(error.failure, suite.migration, message)) return;
        const failure = new Error('Unexpected inverse refusal for ' + name, { cause: error });
        failure.failure = error.failure;
        throw failure;
      }
      throw new Error('Expected the inverse to refuse tamper case: ' + name);
    });
  }
  await timed(inverseCheck(suite), async () => {
    await psql('-f', containerDir + '/' + suite.migration);
    const combined = await psql('-f', containerDir + '/tests/' + suite.inverse);
    const result = assessFile(suite.inverse, { status: 0, combined }, []);
    if (!result.ok || !result.complete) {
      const failed = result.failures.map(({ number, assertion }) => number + ' - ' + assertion).join(', ');
      throw new Error('Rollback pgTAP failed or incomplete: ' + suite.inverse + (failed ? ' (' + failed + ')' : ''));
    }
  });
}

module.exports = { rollbackDir, containerDir, rollbackFiles, rollbackChecks, rollbackBatches, runRollbackSuite };
