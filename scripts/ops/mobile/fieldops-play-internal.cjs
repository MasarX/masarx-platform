'use strict';

const { createHash, sign } = require('node:crypto');
const { appendFileSync, readFileSync } = require('node:fs');
const { package_name: packageName, play_internal: play } = require('../../../config/ci/fieldops-android.json');
const { parseRetryAfterMs } = require('../ci/github-api.js');

// Google Play names the phone internal-testing track "qa" in its publishing API.
const internalTrack = 'qa';

function validatePublicDevConfig(url, key) {
  const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(url ?? '')?.[1];
  if (!ref) throw new Error('FIELDOPS_PLAY_DEV_SUPABASE_URL must be the public DEV project URL.');
  if (/^sb_publishable_[\w-]+$/.test(key ?? '')) return;

  try {
    const payload = /^[\w-]+\.([\w-]+)\.[\w-]+$/.exec(key ?? '')?.[1];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (claims?.role === 'anon' && claims.ref === ref) return;
  } catch {
    // Never print a supplied key or its claims.
  }
  throw new Error('FIELDOPS_PLAY_DEV_SUPABASE_ANON_KEY must be a browser-public DEV key.');
}

function tokenForm(credentials, issued) {
  try {
    const account = JSON.parse(credentials);
    if (account.type !== 'service_account' || typeof account.client_email !== 'string' ||
        !account.client_email.trim() || typeof account.private_key !== 'string') {
      throw new Error();
    }
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg: 'RS256', typ: 'JWT' });
    const claims = encode({
      iss: account.client_email, scope: play.scope, aud: play.token_url, iat: issued, exp: issued + 300,
    });
    const unsigned = header + '.' + claims;
    const signature = sign('RSA-SHA256', Buffer.from(unsigned), account.private_key).toString('base64url');
    return new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: unsigned + '.' + signature,
    });
  } catch {
    throw new Error('Configure FIELDOPS_PLAY_SERVICE_ACCOUNT_JSON with valid service-account credentials.');
  }
}

function isNetworkError(error) {
  // Fetch also rejects for policy errors such as a blocked redirect, which have no transport error code.
  const { name, message, cause } = error ?? {};
  return name === 'TimeoutError' || name === 'AbortError' ||
    (name === 'TypeError' && (message === 'terminated' ||
      (message === 'fetch failed' && (!cause || typeof cause.code === 'string' || cause.name === 'AggregateError'))));
}

async function requestJson(send, operation, url, options, { timeout = 20_000, attempts = 3 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try {
      response = await send(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeout) });
      if (response.ok) return await response.json();
    } catch (error) {
      if (attempt === attempts || !isNetworkError(error)) {
        const detail = response ? ' returned unreadable JSON.' : ' did not return a response.';
        throw new Error(operation + detail + ' Check Play before redispatching.');
      }
    }

    let delayMs = 1000 * 2 ** (attempt - 1);
    if (response && !response.ok) {
      const { status } = response;
      await response.body?.cancel().catch(() => {});
      const retryable = status === 429 || (status >= 500 && status < 600);
      if (attempt === attempts || !retryable) {
        const nextStep = attempts === 1 && retryable ? ' Check Play before redispatching.' : '';
        throw new Error(operation + ' failed (HTTP ' + status + ').' + nextStep);
      }
      delayMs = Math.max(delayMs, parseRetryAfterMs(response.headers.get('retry-after')));
      // Node turns delays above the maximum timer duration into a 1 ms delay.
      if (delayMs > 2_147_483_647) throw new Error(operation + ' returned a Retry-After beyond the supported delay.');
    }
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
}

const bundleSha256 = bundle => createHash('sha256').update(bundle).digest('hex');

async function publishInternalDraft(bundle, credentials, send = fetch, issued = Math.floor(Date.now() / 1000)) {
  const authorization = await requestJson(send, 'Play authorization', play.token_url, {
    method: 'POST', body: tokenForm(credentials, issued),
  });
  const token = authorization?.access_token;
  if (typeof token !== 'string' || !/^[\w.~-]+$/.test(token)) {
    throw new Error('Play authorization did not return a usable token.');
  }

  const headers = { Authorization: 'Bearer ' + token };
  const jsonHeaders = { ...headers, 'Content-Type': 'application/json' };
  const appPath = '/androidpublisher/v3/applications/' + packageName + '/edits';
  const api = play.publisher_url + appPath;
  const edit = await requestJson(send, 'Create Play edit', api, { method: 'POST', headers: jsonHeaders, body: '{}' });
  if (typeof edit?.id !== 'string' || !/^[\w-]+$/.test(edit.id)) {
    throw new Error('Play did not return a usable edit ID.');
  }

  const editPath = '/' + edit.id;
  const upload = await requestJson(send, 'Upload Play bundle', play.publisher_url + '/upload' + appPath + editPath + '/bundles?uploadType=media', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: bundle,
  }, { timeout: 120_000 });
  const versionCode = upload?.versionCode;
  if (!Number.isInteger(versionCode) || versionCode <= 0 ||
      typeof upload.sha256 !== 'string' || upload.sha256.toLowerCase() !== bundleSha256(bundle)) {
    throw new Error('Play did not confirm the signed bundle SHA-256 and version code.');
  }

  const release = { status: 'draft', versionCodes: [String(versionCode)] };
  const track = await requestJson(send, 'Set Play internal draft', api + editPath + '/tracks/' + internalTrack, {
    method: 'PUT', headers: jsonHeaders, body: JSON.stringify({ track: internalTrack, releases: [release] }),
  });
  if (track?.track !== internalTrack || !Array.isArray(track.releases) || !track.releases.some(candidate =>
    candidate?.status === release.status && Array.isArray(candidate.versionCodes) &&
    candidate.versionCodes.includes(String(versionCode)))) {
    throw new Error('Play did not confirm the internal draft.');
  }
  // Play may have committed the edit before returning an ambiguous response.
  await requestJson(send, 'Commit Play edit', api + editPath + ':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW&changesNotSentForReview=true', {
    method: 'POST', headers,
  }, { attempts: 1 });
  return versionCode;
}

async function main(command, bundlePath, env) {
  if (command === 'validate-dev') {
    validatePublicDevConfig(env.FIELDOPS_PLAY_DEV_SUPABASE_URL, env.FIELDOPS_PLAY_DEV_SUPABASE_ANON_KEY);
    return;
  }
  if (command !== 'publish' || !bundlePath || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? '') || !env.GITHUB_STEP_SUMMARY) {
    throw new Error('Play upload needs a signed AAB and the workflow commit and summary.');
  }
  const bundle = readFileSync(bundlePath);
  if (!bundle.length) throw new Error('The signed AAB is empty.');
  appendFileSync(env.GITHUB_STEP_SUMMARY, 'Commit SHA: ' + env.GITHUB_SHA + '\n\nAAB SHA-256: ' + bundleSha256(bundle) + '\n');
  const versionCode = await publishInternalDraft(bundle, env.FIELDOPS_PLAY_SERVICE_ACCOUNT_JSON);
  appendFileSync(env.GITHUB_STEP_SUMMARY, '\nPlay internal draft version code: ' + versionCode + '\n');
}

if (require.main === module) {
  main(process.argv[2], process.argv[3], process.env).catch(error => {
    console.error('::error::' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { publishInternalDraft, validatePublicDevConfig };
