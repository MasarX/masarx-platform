'use strict';

function bindProviderFetch(target, fetch) {
  return async (url, init) => {
    if (url !== target || init?.method !== 'POST') {
      throw new Error('Provider request is outside the certification sandbox');
    }
    return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  };
}

if (process.env.PROVIDER_CERTIFICATION_TARGET) {
  globalThis.fetch = bindProviderFetch(process.env.PROVIDER_CERTIFICATION_TARGET, globalThis.fetch);
}

module.exports = { bindProviderFetch };
