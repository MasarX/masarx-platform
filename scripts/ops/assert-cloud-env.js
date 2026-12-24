#!/usr/bin/env node
/**
 * assert-cloud-env.js
 * Fails fast when cloud environment variables are missing or point to non-cloud endpoints.
 * This enforces "live cloud tests only" (no localhost, no mocks) for gating.
 */
/* eslint-disable no-console */
const net = require('net');
const { loadEnv } = require('../utils/load-env');
const { getJwtRole } = require('../utils/jwt');
const { resolveConfig: resolveGuardedEgressProxyProofConfig } = require('./verify-api-caller-guarded-egress-proxy');

function isTruthy(value) {
  return /^(1|true|yes)$/i.test(String(value || '').trim());
}

function isPreviewEnv(env) {
  if (!env || typeof env !== 'object') return false;
  if (isTruthy(env.PREVIEW_MODE) || isTruthy(env.CI_PREVIEW) || isTruthy(env.VERIFY_PREVIEW)) {
    return true;
  }
  for (const key of [
    'PREVIEW_SUPABASE_ACCESS_TOKEN',
    'PREVIEW_SUPABASE_ORG_ID',
    'PREVIEW_PROJECT_NAME',
    'PREVIEW_PROJECT_REF',
  ]) {
    if (String(env[key] || '').trim()) return true;
  }
  return false;
}

function requireEnv(env, name) {
  const v = (env[name] || '').trim();
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

function assertDbJwt(env, name, expectedRole) {
  const token = (env[name] || '').trim();
  if (!token) throw new Error(`Missing required environment variable: ${name}`);
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error(`${name} must be a JWT with 3 segments`);
  const role = getJwtRole(token).toLowerCase();
  if (!role) throw new Error(`${name} missing role claim`);
  if (role === expectedRole.toLowerCase()) return;
  if (role !== expectedRole.toLowerCase()) {
    throw new Error(`${name} must have role=${expectedRole}; got role=${role}`);
  }
}

function extractHostFromAuthorityEntry(rawEntry) {
  const trimmed = String(rawEntry || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const stripped = trimmed.replace(/\]:\d*$/, ']');
    return stripped;
  }
  return trimmed.replace(/:\d*$/, '').trim();
}

function parsePgUri(uri) {
  const withoutScheme = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const hashIdx = withoutScheme.indexOf('#');
  const beforeHash = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
  const queryIdx = beforeHash.indexOf('?');
  const beforeQuery = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash;
  const rawAuthority = beforeQuery.split('/')[0];
  const rawHostSection = rawAuthority.includes('@')
    ? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1)
    : rawAuthority;

  const parseRawAuthority = () => {
    const hosts = [];
    let hasEmptyHost = !rawHostSection.trim();
    if (rawHostSection.trim()) {
      for (const rawEntry of rawHostSection.split(',')) {
        const entryHost = extractHostFromAuthorityEntry(rawEntry);
        if (!entryHost) {
          hasEmptyHost = true;
        } else {
          hosts.push(entryHost);
        }
      }
    }
    const rawQuery = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : '';
    return {
      hosts,
      hasEmptyHost,
      searchParams: rawQuery ? new URLSearchParams(rawQuery) : null,
    };
  };

  if (rawHostSection.includes('\\')) {
    return parseRawAuthority();
  }

  try {
    const rewritten = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, (m) =>
      m.toLowerCase().startsWith('http') ? m : 'http://',
    );
    const u = new URL(rewritten);
    const hosts = [];
    let hasEmptyHost = !u.hostname;
    if (u.hostname) {
      for (const rawEntry of u.hostname.split(',')) {
        const entryHost = extractHostFromAuthorityEntry(rawEntry);
        if (!entryHost) {
          hasEmptyHost = true;
        } else {
          hosts.push(entryHost);
        }
      }
    }
    return { hosts, hasEmptyHost, searchParams: u.searchParams };
  } catch {
    return parseRawAuthority();
  }
}

function parseLibpqKeyValuePairs(dsn) {
  const v = String(dsn || '').trim();
  const pairs = [];
  if (!v) return { isKv: false, pairs, malformed: false };

  let i = 0;
  const len = v.length;
  const isSpace = (ch) =>
    ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v';

  while (i < len) {
    while (i < len && isSpace(v[i])) i += 1;
    if (i >= len) break;

    const keyStart = i;
    while (i < len && !isSpace(v[i]) && v[i] !== '=') i += 1;
    const key = v.slice(keyStart, i);
    if (!/^[a-z_][a-z0-9_]*$/i.test(key)) {
      return { isKv: pairs.length > 0, pairs, malformed: pairs.length > 0 };
    }

    while (i < len && isSpace(v[i])) i += 1;
    if (i >= len || v[i] !== '=') {
      return { isKv: pairs.length > 0, pairs, malformed: pairs.length > 0 };
    }
    i += 1;

    while (i < len && isSpace(v[i])) i += 1;
    if (i >= len) {
      pairs.push({ key: key.toLowerCase(), value: '' });
      break;
    }

    let value = '';
    // Per PostgreSQL libpq conninfo_parse, only single quote opens a quoted value;
    // double quote is a literal character inside unquoted values.
    if (v[i] === "'") {
      i += 1;
      let closed = false;
      while (i < len) {
        if (v[i] === '\\' && i + 1 < len) {
          value += v[i + 1];
          i += 2;
          continue;
        }
        if (v[i] === "'") {
          closed = true;
          i += 1;
          break;
        }
        value += v[i];
        i += 1;
      }
      if (!closed) {
        return { isKv: true, pairs, malformed: true };
      }
    } else {
      while (i < len && !isSpace(v[i])) {
        if (v[i] === '\\' && i + 1 < len) {
          value += v[i + 1];
          i += 2;
          continue;
        }
        value += v[i];
        i += 1;
      }
    }

    pairs.push({ key: key.toLowerCase(), value: value.trim() });
  }

  return { isKv: pairs.length > 0, pairs, malformed: false };
}

function parsePgHost(dsn) {
  // objectives:allow DSN_URL Justification: needed to parse DATABASE_URL and enforce cloud-only hostnames
  // Use URL semantics for URL-style DSNs and fall back to libpq-style
  // key/value parsing (e.g., host=... dbname=...) or bare postgres DSNs
  // (user:pass@host:port/dbname) when needed.
  if (!dsn) return '';
  const v = String(dsn).trim();

  // URL-style DSN: <scheme>://user:pass@host:port/db?params
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    const uri = parsePgUri(v);
    return uri.hosts.length > 0 ? uri.hosts[0] : '';
  }

  // libpq-style: host=... port=... dbname=... (optional whitespace around '=')
  const kv = parseLibpqKeyValuePairs(v);
  if (kv.isKv) {
    const hostPair = kv.pairs.find((pair) => pair.key === 'host' && pair.value);
    if (hostPair) {
      return hostPair.value.split(',')[0].trim();
    }
    const hostaddrPair = kv.pairs.find((pair) => pair.key === 'hostaddr' && pair.value);
    if (hostaddrPair) {
      return hostaddrPair.value.split(',')[0].trim();
    }
    return '';
  }

  // Bare postgres DSN without a scheme but with userinfo:
  //   user:pass@host:port/dbname?params
  // or just:
  //   host:port/dbname
  try {
    let rest = v;
    const atIdx = rest.indexOf('@');
    if (atIdx >= 0) {
      rest = rest.slice(atIdx + 1);
    }
    const slashIdx = rest.indexOf('/');
    const hostPort = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const hostOnly = extractHostFromAuthorityEntry(hostPort);
    if (hostOnly) {
      return hostOnly.replace(/^['"]|['"]$/g, '');
    }
  } catch {
    // fall through to empty return
  }

  return '';
}

function isSupabaseHost(host) {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.supabase\.(?:co|com)$/i.test(
    String(host || '').trim(),
  );
}

function stripHostBrackets(host) {
  return String(host || '').trim().replace(/^\[|\]$/g, '');
}

function isLoopbackOrLocalIpv4(addr) {
  if (net.isIP(addr) !== 4) return false;
  const firstOctet = Number(addr.split('.')[0]);
  return firstOctet === 127 || firstOctet === 0;
}

function canonicalizeIpv6(addr) {
  const withoutZone = String(addr || '').split('%')[0];
  try {
    return stripHostBrackets(new URL(`http://[${withoutZone}]/`).hostname).toLowerCase();
  } catch {
    return '';
  }
}

function isLoopbackOrLocalHost(host) {
  const normalized = stripHostBrackets(host).toLowerCase();
  if (!normalized) return false;
  const dnsNormalized = normalized.replace(/\.+$/, '');
  // objectives:allow LOCALHOST Justification: guard rejects localhost/loopback addresses to enforce cloud usage
  if (
    dnsNormalized === 'localhost'
    || dnsNormalized.endsWith('.localhost')
    || dnsNormalized.endsWith('.local')
  ) {
    return true;
  }
  if (isLoopbackOrLocalIpv4(normalized)) {
    return true;
  }
  if (net.isIP(normalized) === 6) {
    // Any zone-scoped IPv6 literal (e.g., %lo0, %eth0) targets a local interface.
    if (normalized.includes('%')) return true;
    const canonical = canonicalizeIpv6(normalized);
    if (!canonical) return true;
    if (canonical === '::1' || canonical === '::') return true;
    if (/^fe[89ab][0-9a-f]:/i.test(canonical)) return true;
    const mappedMatch = canonical.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (mappedMatch) {
      const hi = parseInt(mappedMatch[1], 16);
      const lo = parseInt(mappedMatch[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isLoopbackOrLocalIpv4(ipv4)) return true;
    }
    const dottedMapped = canonical.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
    if (dottedMapped && isLoopbackOrLocalIpv4(dottedMapped[1])) return true;
  }
  return false;
}

function collectSearchParams(searchParams, params) {
  if (!searchParams) return;
  for (const [rawKey, rawVal] of searchParams.entries()) {
    const key = String(rawKey || '').trim().toLowerCase();
    const val = String(rawVal || '').trim();
    if (key === 'service' || key === 'servicefile') {
      params.hasService = true;
    } else if (key === 'host') {
      if (!val) {
        params.hasEmptyHost = true;
        continue;
      }
      for (const entry of val.split(',')) {
        const item = entry.trim();
        if (!item) {
          params.hasEmptyHost = true;
        } else {
          params.hosts.push(item);
        }
      }
    } else if (key === 'hostaddr') {
      if (!val) continue;
      for (const entry of val.split(',')) {
        const item = entry.trim();
        if (item) params.hostaddrs.push(item);
      }
    }
  }
}

function extractPgConnectionParams(dsn) {
  const v = String(dsn || '').trim();
  const params = {
    hosts: [],
    hostaddrs: [],
    hasService: false,
    hasEmptyHost: false,
    malformedKv: false,
  };
  if (!v) return params;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
    const uri = parsePgUri(v);
    params.hosts.push(...uri.hosts);
    if (uri.hasEmptyHost) params.hasEmptyHost = true;
    collectSearchParams(uri.searchParams, params);
    return params;
  }

  const kv = parseLibpqKeyValuePairs(v);
  if (kv.isKv) {
    params.malformedKv = kv.malformed;
    for (const { key, value } of kv.pairs) {
      if (key === 'service' || key === 'servicefile') {
        params.hasService = true;
      } else if (key === 'host') {
        if (!value) {
          params.hasEmptyHost = true;
          continue;
        }
        for (const entry of value.split(',')) {
          const item = entry.trim();
          if (!item) {
            params.hasEmptyHost = true;
          } else {
            params.hosts.push(item);
          }
        }
      } else if (key === 'hostaddr') {
        if (!value) continue;
        for (const entry of value.split(',')) {
          const item = entry.trim();
          if (item) params.hostaddrs.push(item);
        }
      }
    }
    return params;
  }

  const queryIdx = v.indexOf('?');
  if (queryIdx >= 0) {
    const rawQuery = v.slice(queryIdx + 1).split('#')[0];
    if (rawQuery) {
      collectSearchParams(new URLSearchParams(rawQuery), params);
    }
  }
  return params;
}

function normalizeHostLike(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.includes('://')) {
    try {
      return String(new URL(raw).hostname || '').trim().toLowerCase();
    } catch {
      return '';
    }
  }
  return raw.split(/[/?#]/)[0].split(':')[0].trim().toLowerCase();
}

function parseProjectRefFromDbHost(host) {
  const normalized = String(host || '').trim().toLowerCase();
  const match = normalized.match(/^db\.([^.]+)\.supabase\.(co|com)$/i);
  return match && match[1] ? match[1] : '';
}

function parseProjectRefFromSupabaseHost(host) {
  const normalized = String(host || '').trim().toLowerCase();
  const match = normalized.match(/^([^.]+)\.supabase\.(co|com)$/i);
  return match && match[1] ? match[1] : '';
}

function looksLikeSupabaseProjectRef(value) {
  return /^[a-z0-9]{16,32}$/i.test(String(value || '').trim());
}

function parseJwtPayload(token) {
  const raw = String(token || '').trim();
  const segments = raw.split('.');
  if (segments.length < 2) return null;
  try {
    const normalized = segments[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function parseProjectRefFromIssuer(issuer) {
  const raw = String(issuer || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return parseProjectRefFromSupabaseHost(u.hostname);
  } catch {
    return '';
  }
}

function parseProjectRefFromJwtClaims(token) {
  const payload = parseJwtPayload(token);
  if (!payload || typeof payload !== 'object') return '';
  const directRef = String(payload.ref || '').trim().toLowerCase();
  if (looksLikeSupabaseProjectRef(directRef)) return directRef;
  const fromIssuer = parseProjectRefFromIssuer(payload.iss || payload.issuer);
  if (looksLikeSupabaseProjectRef(fromIssuer)) return fromIssuer;
  return '';
}

function parseAllowedCustomSupabaseHosts(value) {
  return String(value || '')
    .split(/[,\n;]/)
    .map((entry) => normalizeHostLike(entry))
    .filter(Boolean);
}

function validateCloudEnv({ env } = {}) {
  const processEnv = env || process.env;
  const dbUrl = requireEnv(processEnv, 'DATABASE_URL');

  const preview = isPreviewEnv(processEnv);

  const edgeRequireDbJwtRaw = String(processEnv.EDGE_REQUIRE_DB_JWT || '').trim();
  const edgeRequireDbJwt = edgeRequireDbJwtRaw || (preview ? '0' : '');
  if (!preview && edgeRequireDbJwt !== '1') {
    throw new Error(
      `EDGE_REQUIRE_DB_JWT must be set to 1 for cloud gating (got: ${edgeRequireDbJwtRaw || '(empty)'})`,
    );
  }
  if (preview && edgeRequireDbJwt !== '0' && edgeRequireDbJwt !== '1') {
    throw new Error(
      `EDGE_REQUIRE_DB_JWT must be 0 or 1 for preview environments (got: ${edgeRequireDbJwtRaw || '(empty)'})`,
    );
  }

  // SUPABASE_URL is commonly used in integration/edge tests
  const supaUrl = String(processEnv.SUPABASE_URL || '').trim();
  const supaAccessToken = String(processEnv.SUPABASE_ACCESS_TOKEN || '').trim();

  const internalRoles = String(processEnv.EDGE_INTERNAL_CALLER_ROLES || '').trim();
  if (!internalRoles) {
    throw new Error('Missing required environment variable: EDGE_INTERNAL_CALLER_ROLES');
  }
  const parsedInternalRoles = internalRoles
    .split(',')
    .map((role) => String(role || '').trim().toLowerCase())
    .filter(Boolean);
  const forbiddenRoles = parsedInternalRoles.filter((role) => role === 'anon' || role === 'authenticated');
  if (forbiddenRoles.length) {
    throw new Error(
      `EDGE_INTERNAL_CALLER_ROLES must not include anon/authenticated (found: ${forbiddenRoles.join(', ')})`,
    );
  }

  const host = parsePgHost(dbUrl);
  if (!host) throw new Error('Could not parse DATABASE_URL host');

  // Disallow local endpoints for gating
  if (isLoopbackOrLocalHost(host)) {
    throw new Error(`DATABASE_URL must point to cloud; got host=${host}`);
  }

  // Enforce Supabase cloud endpoints for this repository on the configured route.
  if (!isSupabaseHost(host)) {
    throw new Error(`DATABASE_URL host must end with .supabase.co or .supabase.com; got ${host}`);
  }

  const pgParams = extractPgConnectionParams(dbUrl);
  if (pgParams.malformedKv) {
    throw new Error('DATABASE_URL contains malformed libpq key-value syntax');
  }
  if (pgParams.hasService) {
    throw new Error('DATABASE_URL must not use service or servicefile parameters');
  }
  if (pgParams.hasEmptyHost) {
    throw new Error('DATABASE_URL must not contain empty host entries');
  }
  for (const paramHost of pgParams.hosts) {
    if (isLoopbackOrLocalHost(paramHost)) {
      throw new Error(`DATABASE_URL must point to cloud; got host=${paramHost}`);
    }
    if (!isSupabaseHost(paramHost)) {
      throw new Error(`DATABASE_URL host must end with .supabase.co or .supabase.com; got ${paramHost}`);
    }
  }
  for (const paramHostaddr of pgParams.hostaddrs) {
    const normalizedAddr = stripHostBrackets(paramHostaddr);
    if (isLoopbackOrLocalHost(normalizedAddr)) {
      throw new Error(`DATABASE_URL must point to cloud; got hostaddr=${paramHostaddr}`);
    }
    if (net.isIP(normalizedAddr) === 0) {
      throw new Error(`DATABASE_URL hostaddr must be a valid IP literal; got ${paramHostaddr}`);
    }
  }

  if (supaUrl) {
    try {
      const u = new URL(supaUrl);
      const supaHost = String(u.hostname || '').trim().toLowerCase();
      const dbProjectRef = parseProjectRefFromDbHost(host);
      const directDbHost = parsePgHost(String(processEnv.DATABASE_URL_DIRECT || ''));
      const poolerDbHost = parsePgHost(String(processEnv.DATABASE_URL_POOLER || ''));
      const directProjectRef = parseProjectRefFromDbHost(directDbHost);
      const poolerProjectRef = parseProjectRefFromDbHost(poolerDbHost);
      const envProjectRef = String(processEnv.SUPABASE_PROJECT_ID || '').trim().toLowerCase();
      const anonProjectRef = parseProjectRefFromJwtClaims(processEnv.SUPABASE_ANON_KEY || '');
      const expectedProjectRef = looksLikeSupabaseProjectRef(envProjectRef)
        ? envProjectRef
        : (dbProjectRef || directProjectRef || poolerProjectRef || anonProjectRef);

      if (!isSupabaseHost(supaHost)) {
        const allowedHosts = new Set(
          parseAllowedCustomSupabaseHosts(processEnv.SUPABASE_ALLOWED_CUSTOM_DOMAINS),
        );
        if (!allowedHosts.has(supaHost)) {
          throw new Error(
            `SUPABASE_URL custom host ${supaHost} is not allowed; set SUPABASE_ALLOWED_CUSTOM_DOMAINS to include it`,
          );
        }
        if (!looksLikeSupabaseProjectRef(envProjectRef)) {
          throw new Error(
            'SUPABASE_PROJECT_ID must be set to the project ref when SUPABASE_URL uses a custom domain',
          );
        }
      }

      if (looksLikeSupabaseProjectRef(expectedProjectRef)) {
        const directCandidates = [dbProjectRef, directProjectRef, poolerProjectRef, anonProjectRef]
          .filter((value) => looksLikeSupabaseProjectRef(value));
        const mismatch = directCandidates.find((value) => value !== expectedProjectRef);
        if (mismatch) {
          throw new Error(
            `Project mismatch: expected ${expectedProjectRef} but found ${mismatch} from DB/JWT sources`,
          );
        }

        const urlProjectRef = parseProjectRefFromSupabaseHost(supaHost);
        if (urlProjectRef && urlProjectRef !== expectedProjectRef) {
          throw new Error(
            `Project mismatch between SUPABASE_URL (${urlProjectRef}) and expected project (${expectedProjectRef})`,
          );
        }
      }
    } catch (e) {
      throw new Error(`SUPABASE_URL is not a valid URL: ${e.message}`);
    }
  }

  // If running in CI (GitHub), assert common secrets presence
  const isCI = String(processEnv.GITHUB_ACTIONS || '').toLowerCase() === 'true';
  if (isCI) {
    const missing = [];
    // These are commonly used across integration and edge tests; presence avoids falling back to mocks.
    for (const k of ['SUPABASE_URL', 'SUPABASE_ACCESS_TOKEN']) {
      if (!processEnv[k] || String(processEnv[k]).trim() === '') missing.push(k);
    }
    if (missing.length) {
      throw new Error(`Missing required cloud secrets in CI: ${missing.join(', ')}`);
    }
  }

  if (isTruthy(processEnv.LABEL_RENDERER_DB_JWT_ALLOW_SERVICE_ROLE_FALLBACK)) {
    throw new Error(
      'LABEL_RENDERER_DB_JWT_ALLOW_SERVICE_ROLE_FALLBACK is not supported; strict label-renderer DB JWT role enforcement is mandatory.',
    );
  }

  // Enforce least-privilege DB JWTs for edge RPC access with exact role matching.
  if (edgeRequireDbJwt === '1') {
    assertDbJwt(processEnv, 'API_GATEWAY_DB_JWT', 'edge_api_gateway_role');
    assertDbJwt(processEnv, 'WEBHOOK_DB_JWT', 'edge_webhook_role');
    assertDbJwt(processEnv, 'API_CALLER_DB_JWT', 'edge_api_caller_role');
    assertDbJwt(processEnv, 'LABEL_RENDERER_DB_JWT', 'edge_label_renderer_role');
  }

  if (isTruthy(processEnv.API_CALLER_GUARDED_EGRESS_PROOF_REQUIRED)) {
    resolveGuardedEgressProxyProofConfig(
      processEnv,
      processEnv.API_CALLER_GUARDED_EGRESS_PROOF_LANE,
    );
  }

  return {
    preview,
    edgeRequireDbJwt,
    supaAccessTokenPresent: Boolean(supaAccessToken),
  };
}

function main() {
  loadEnv();
  try {
    const res = validateCloudEnv({ env: process.env });
    if (res.preview && res.edgeRequireDbJwt !== '1') {
      console.log(
        `[assert-cloud-env] Preview environment detected; EDGE_REQUIRE_DB_JWT=${res.edgeRequireDbJwt} (edge DB JWT assertions skipped)`,
      );
    }
    console.log('[assert-cloud-env] Cloud environment validated');
  } catch (err) {
    console.error(`[assert-cloud-env] ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  isPreviewEnv,
  isTruthy,
  parsePgHost,
  parseProjectRefFromDbHost,
  parseProjectRefFromSupabaseHost,
  parseProjectRefFromJwtClaims,
  parseAllowedCustomSupabaseHosts,
  validateCloudEnv,
};
