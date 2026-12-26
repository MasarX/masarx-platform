const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');

const SUPABASE_CA_PATH = path.join(__dirname, '../../config/certs/supabase-prod-ca-2021.crt');
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|::1)$/;
// Names that only resolve inside the disposable Docker stacks (compose "db", Supabase CLI, host gateway).
const DOCKER_HOST = /^(?:db|supabase_db_[a-z0-9_.-]+|host\.docker\.internal)$/;

// Mirrors how pg reads a URL: query parameters win over the authority, and the last duplicate wins.
function parseDsn(dsn) {
  const raw = String(dsn || '').trim();
  let url;
  try {
    url = new URL(raw.replace('@/', '@___empty___/'), 'postgres://base');
  } catch {
    throw new Error('Invalid database URL');
  }
  const param = (name) => String(url.searchParams.getAll(name).at(-1) || '').trim();
  const authority = url.hostname === '___empty___' ? '' : decodeURIComponent(url.hostname);
  const host = (param('host') || authority || process.env.PGHOST || 'localhost')
    .replace(/^\[(.+)\]$/, '$1').toLowerCase();
  const isLocal = raw.startsWith('/') || host.startsWith('/') || LOOPBACK_HOST.test(host) || DOCKER_HOST.test(host);
  return { raw, url, isLocal, rootCert: param('sslmode') === 'verify-full' ? param('sslrootcert') : '' };
}

/**
 * Connection options for `new Client()`/`new Pool()`. Loopback and disposable Docker hosts follow the URL and
 * default to no TLS. Every other host is verified, whatever weaker sslmode or PGSSLMODE says.
 */
function pgConnectionOptions(dsn) {
  const { raw, url, isLocal, rootCert } = parseDsn(dsn);
  if (isLocal) return { connectionString: raw, ssl: false };
  if (rootCert && rootCert !== 'system') return { connectionString: raw };
  // pg lets URL TLS parameters replace the ssl option, so they must not stay in the URL.
  for (const name of ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) url.searchParams.delete(name);
  return {
    connectionString: url.toString(),
    ssl: { ca: [...tls.rootCertificates, fs.readFileSync(SUPABASE_CA_PATH, 'utf8')], rejectUnauthorized: true },
  };
}

/** The same rule as a URL for psql and pg_dump, which take one CA file and reject sslmode=no-verify. */
function libpqConnectionUrl(dsn) {
  const { raw, url, isLocal, rootCert } = parseDsn(dsn);
  if (isLocal) return raw.replace(/sslmode=no-verify/gi, 'sslmode=require');
  if (rootCert) return raw;
  for (const name of ['ssl', 'uselibpqcompat']) url.searchParams.delete(name);
  url.searchParams.set('sslmode', 'verify-full');
  url.searchParams.set('sslrootcert', SUPABASE_CA_PATH);
  return url.toString().replace('@___empty___/', '@/');
}

module.exports = { SUPABASE_CA_PATH, libpqConnectionUrl, pgConnectionOptions };
