'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { drainIngressRedaction } = require('../ops/backfill-ingress-persisted-redaction');
const { isCanonicalSupabasePoolerHost } = require('../ops/workspace/supabase-api');

async function proveIngressRedaction(env = process.env) {
  const { DEPLOY_ENV: environment, SUPABASE_PROJECT_REF: projectRef, SUPABASE_DB_PASSWORD: password } = env;
  if (!['dev', 'stg'].includes(environment) || !/^[a-z]{20}$/.test(projectRef ?? '') || !password) {
    throw new Error('Ingress redaction target configuration is invalid');
  }

  const pooler = URL.parse(fs.readFileSync('supabase/.temp/pooler-url', 'utf8').trim());
  if (pooler?.protocol !== 'postgresql:' || pooler.username !== 'postgres.' + projectRef
      || pooler.port !== '5432' || pooler.pathname !== '/postgres' || !isCanonicalSupabasePoolerHost(pooler.hostname)) {
    throw new Error('Ingress redaction target does not match the linked session pooler');
  }

  const database = new URL('postgresql://' + pooler.host + '/postgres');
  database.username = pooler.username;
  database.password = encodeURIComponent(password);
  database.searchParams.set('sslmode', 'verify-full');
  database.searchParams.set('sslrootcert', join(__dirname, '../../config/certs/supabase-prod-ca-2021.crt'));

  const result = await drainIngressRedaction({ connectionString: database.href });
  if (result?.status !== 'complete') throw new Error('Ingress redaction drain did not complete');
}

if (require.main === module) {
  proveIngressRedaction()
    .then(() => console.log('ingress_redaction_backfill=complete'))
    .catch(() => {
      console.error('::error::Ingress redaction drain did not complete on the linked database.');
      process.exitCode = 1;
    });
}

module.exports = { proveIngressRedaction };
