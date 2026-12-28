import securityHeaders from '../../../apps/shared/security-headers.js';

const { buildFieldopsSecurityHeaders, buildSecurityHeaders, buildStaticSecurityHeaders } = securityHeaders;

function staticResponseHeaders(extra = {}) {
  const headers = new Headers(extra);
  for (const { key, value } of buildStaticSecurityHeaders()) {
    headers.set(key, value);
  }
  return headers;
}

function isConfiguredOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.origin === value && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function buildHealthResponse(method, env) {
  const ready = typeof env?.ASSETS?.fetch === 'function'
    && isConfiguredOrigin(env?.SUPABASE_URL)
    && typeof env?.NONCE_PLACEHOLDER === 'string'
    && env.NONCE_PLACEHOLDER.trim().length > 0;
  return new Response(method === 'HEAD' ? null : JSON.stringify({ ok: ready, service: 'console-v2' }), {
    status: ready ? 200 : 503,
    headers: staticResponseHeaders({
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    }),
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.origin !== env.DEV_ORIGIN) {
      return new Response(null, { status: 404, headers: staticResponseHeaders({ 'Cache-Control': 'no-store' }) });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, {
        status: 405,
        headers: staticResponseHeaders({ Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }),
      });
    }
    if (url.pathname === '/healthz') {
      return buildHealthResponse(request.method, env);
    }

    const fieldops = env.FIELDOPS_BASE_PATH;
    if (fieldops && url.pathname === fieldops) {
      return new Response(null, {
        status: 307,
        headers: staticResponseHeaders({ Location: `${fieldops}/${url.search}`, 'Cache-Control': 'no-store' }),
      });
    }
    if (fieldops && url.pathname.startsWith(`${fieldops}/`)) {
      if (url.pathname === `${fieldops}/`) url.pathname += 'index.html';
      const asset = await env.ASSETS.fetch(new Request(url, { method: request.method }));
      const response = new Response(asset.body, asset);
      for (const { key, value } of buildFieldopsSecurityHeaders({
        supabaseUrl: env.SUPABASE_URL,
        trustedExternalDataOrigins: env.TRUSTED_EXTERNAL_DATA_ORIGINS,
        mapTileOrigins: env.MAP_TILE_ORIGINS,
      })) {
        response.headers.set(key, value);
      }
      return response;
    }

    // Keep SPA fallback to documents so missing scripts and deploy markers return 404.
    const document = request.headers.get('sec-fetch-mode') === 'navigate'
      || request.headers.get('accept')?.includes('text/html');
    const staticPath = url.pathname.startsWith('/assets/') || url.pathname.startsWith('/__deploy/');
    const asset = await env.ASSETS.fetch(new Request(url, { method: request.method }));
    const response = asset.status === 404 && document && !staticPath
      ? await env.ASSETS.fetch(new Request(new URL('/index.html', url), { method: request.method }))
      : asset;
    if (!response.ok || !response.headers.get('content-type')?.includes('text/html')) return response;

    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18))));
    const rewritten = new Response(response.body, response);
    rewritten.headers.set('Cache-Control', 'no-store');
    for (const header of ['ETag', 'Last-Modified', 'Content-Length']) rewritten.headers.delete(header);
    for (const { key, value } of buildSecurityHeaders({
      nonce,
      nodeEnv: 'production',
      supabaseUrl: env.SUPABASE_URL,
      trustedExternalDataOrigins: env.TRUSTED_EXTERNAL_DATA_ORIGINS,
      mapTileOrigins: env.MAP_TILE_ORIGINS,
      fontStylesheetOrigins: env.FONT_STYLESHEET_ORIGINS,
      fontAssetOrigins: env.FONT_ASSET_ORIGINS,
      sameOriginWorkers: true,
    })) {
      rewritten.headers.set(key, value);
    }
    return new HTMLRewriter().on('[nonce]', {
      element(element) {
        if (element.getAttribute('nonce') === env.NONCE_PLACEHOLDER) {
          element.setAttribute('nonce', nonce);
        }
      },
    }).transform(rewritten);
  },
};
