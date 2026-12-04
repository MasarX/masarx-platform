'use strict';

const { drainIngressRedaction } = require('../ops/backfill-ingress-persisted-redaction');
const { readLinkedSessionPoolerHost, sessionPoolerUrl } = require('../utils/supabase-pooler');

const DRAIN_FAILURES = new Set(['connection_failed', 'lock_held', 'deadline', 'incomplete']);

async function runIngressRedactionGate(env = process.env, logger = console) {
  const { DEPLOY_ENV: environment, SUPABASE_PROJECT_REF: projectRef, SUPABASE_DB_PASSWORD: password } = env;
  const fail = reason => {
    logger.error('::error::Ingress redaction drain failed (reason=' + reason + ').');
    return 1;
  };
  if (!['dev', 'stg'].includes(environment) || !password) return fail('invalid_target');

  let connectionString;
  try {
    connectionString = sessionPoolerUrl(readLinkedSessionPoolerHost(projectRef), projectRef, password);
  } catch {
    return fail('invalid_target');
  }

  let result;
  try {
    result = await drainIngressRedaction({ connectionString, logger });
  } catch (error) {
    const reason = error?.ingressRedactionReason;
    return fail(DRAIN_FAILURES.has(reason) ? reason : 'batch_error');
  }
  if (result?.status !== 'complete') return fail('incomplete');

  logger.log('ingress_redaction_backfill=complete');
  return 0;
}

if (require.main === module) {
  runIngressRedactionGate().then(code => { process.exitCode = code; });
}

module.exports = { runIngressRedactionGate };
