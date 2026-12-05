'use strict';

const fs = require('node:fs');
const { join } = require('node:path');

const REGIONAL_POOLER_HOST = /^aws-(\d+)-([a-z0-9-]+)\.pooler\.supabase\.com$/;
const SESSION_PORT = '5432';
const DATABASE_PATH = '/postgres';

function readLinkedSessionPoolerHost(projectRef) {
  if (!/^[a-z]{20}$/.test(projectRef ?? '')) throw new Error('Invalid linked project reference');
  const url = new URL(fs.readFileSync('supabase/.temp/pooler-url', 'utf8').trim());
  if (url.protocol !== 'postgresql:' || url.username !== 'postgres.' + projectRef
      || url.port !== SESSION_PORT || url.pathname !== DATABASE_PATH || !REGIONAL_POOLER_HOST.test(url.hostname)) {
    throw new Error('Invalid linked session pooler');
  }
  return url.hostname;
}

function primarySessionPoolerHost(poolers) {
  const primary = Array.isArray(poolers) ? poolers.filter(pooler => pooler?.database_type === 'PRIMARY') : [];
  const host = primary[0]?.db_host;
  return primary.length === 1 && typeof host === 'string' && REGIONAL_POOLER_HOST.test(host) ? host : '';
}

function sessionPoolerUrl(host, projectRef, password) {
  const url = new URL('postgresql://' + host + ':' + SESSION_PORT + DATABASE_PATH);
  url.username = 'postgres.' + projectRef;
  url.password = encodeURIComponent(password);
  url.searchParams.set('sslmode', 'verify-full');
  url.searchParams.set('sslrootcert', join(__dirname, '../../config/certs/supabase-prod-ca-2021.crt'));
  return url.href;
}

if (require.main === module) {
  try {
    let host;
    switch (process.argv[2]) {
      case 'linked':
        host = readLinkedSessionPoolerHost(process.env.SUPABASE_PROJECT_REF);
        break;
      case 'primary':
        host = primarySessionPoolerHost(JSON.parse(fs.readFileSync(0, 'utf8')));
        break;
      case 'host':
        host = fs.readFileSync(0, 'utf8');
        break;
    }
    if (!host || !REGIONAL_POOLER_HOST.test(host)) throw new Error('Invalid regional pooler');
    console.log(host);
  } catch {
    process.exitCode = 1;
  }
}

module.exports = { REGIONAL_POOLER_HOST, readLinkedSessionPoolerHost, primarySessionPoolerHost, sessionPoolerUrl };
