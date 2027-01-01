import { createHash } from 'node:crypto';

export const REGISTRY = 'ghcr.io/masarx';
export const REPOSITORY = 'MasarX/masarx-platform';
export const PRODUCTS = Object.freeze(['console', 'console-v2', 'portal', 'landing', 'migrate']);
export const COMMIT = /^[0-9a-f]{40}$/;
export const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HOSTS = ['console', 'console-v2', 'kong', 'landing', 'portal'];
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9]{1,62}$/;
export const sha256 = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

export const LOCK = 1849679201;
export const seal = rows => sha256(JSON.stringify(rows));

function keysAre(value, keys) {
  return value && Object.keys(value).sort().join(',') === keys.join(',');
}

export function readProfile(raw, { synthetic = false } = {}) {
  let profile;
  try {
    profile = JSON.parse(raw);
  } catch {
    throw new Error('Invalid browser build profile JSON');
  }
  if (!keysAre(profile, ['anon_key', 'hosts']) || !keysAre(profile.hosts, HOSTS)) {
    throw new Error('Invalid browser build profile fields');
  }
  const hosts = Object.fromEntries(HOSTS.map(name => [name, profile.hosts[name]]));
  if (Object.values(hosts).some(host => typeof host !== 'string' || !HOSTNAME.test(host)
      || synthetic !== host.endsWith('.example.invalid')) || new Set(Object.values(hosts)).size !== HOSTS.length) {
    throw new Error('Invalid browser build profile origins');
  }
  const key = profile.anon_key;
  if (synthetic ? key !== 'sample-only-anon-key' : !isAnonJwt(key)) {
    throw new Error('Invalid browser build profile anon key');
  }
  const bytes = JSON.stringify({ anon_key: key, hosts }, null, 2) + '\n';
  return { key, bytes, origins: Object.fromEntries(HOSTS.map(name => [name, 'https://' + hosts[name]])) };
}

function isAnonJwt(key) {
  if (typeof key !== 'string' || key.length > 2048 || !/^[\w-]+\.[\w-]+\.[\w-]{43}$/.test(key)) return false;
  try {
    const [header, body] = key.split('.').map(part => Buffer.from(part, 'base64url'));
    const claims = JSON.parse(body);
    return JSON.parse(header).alg === 'HS256' && claims.role === 'anon'
      && Number.isSafeInteger(claims.exp) && claims.exp >= Math.floor(Date.now() / 1000) + 3600;
  } catch {
    return false;
  }
}
