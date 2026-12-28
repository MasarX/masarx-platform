import { createServer } from 'node:http';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { resolve, sep, extname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import securityHeaders from '../../../../apps/shared/security-headers.js';
import worker from '../../../../tooling/apps/console-v2-worker/index.mjs';

const noncePlaceholder = 'MASARX_CSP_NONCE';
const media = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function assetPath(root, pathname) {
  const decoded = decodeURIComponent(pathname);
  if (decoded.split('/').some(part => part.startsWith('.') || ['_headers', '_redirects'].includes(part))
    || decoded.includes('\\') || decoded.includes('\0')) return null;
  const target = resolve(root, '.' + decoded);
  if (target !== root && !target.startsWith(root + sep)) return null;
  return statSync(target, { throwIfNoEntry: false })?.isDirectory() ? resolve(target, 'index.html') : target;
}

function matchesHeaderPattern(pattern, pathname) {
  if (pattern === '/*') return true;
  if (pattern.startsWith('/*.')) return pathname.endsWith(pattern.slice(2));
  if (pattern.endsWith('/*')) return pathname.startsWith(pattern.slice(0, -1));
  return pattern === pathname;
}

function landingHeaders(root, pathname) {
  const policies = readFileSync(resolve(root, '_headers'), 'utf8').trim().split(/\r?\n\r?\n/);
  const headers = new Headers();
  for (const policy of policies) {
    const [pattern, ...entries] = policy.split(/\r?\n/);
    if (matchesHeaderPattern(pattern, pathname)) {
      for (const entry of entries) {
        const trimmed = entry.trim();
        if (trimmed.startsWith('!')) {
          headers.delete(trimmed.slice(1).trim());
          continue;
        }
        const colon = entry.indexOf(':');
        headers.set(entry.slice(0, colon).trim(), entry.slice(colon + 1).trim());
      }
    }
  }
  return headers;
}

function landingRoute(pathname) {
  // These routes mirror the builder's generated _redirects file.
  if (['/ar', '/track', '/ar/track'].includes(pathname)) return { redirect: pathname + '/' };
  return { pathname: pathname.replace(/^(\/(?:ar\/)?drivers\/status)\/.+$/, '$1/index.html') };
}

// The worker only uses HTMLRewriter to replace the build's nonce placeholder.
// Node serves the same trusted HTML and applies the worker's complete CSP policy.
class NonceRewriter {
  on(selector, handler) {
    if (selector !== '[nonce]') throw new Error('Unsupported static HTML transform');
    this.handler = handler;
    return this;
  }

  transform(response) {
    if (!response.body) return response;
    let nonce;
    this.handler.element({
      getAttribute: () => noncePlaceholder,
      setAttribute: (_name, value) => { nonce = value; },
    });
    return response.text().then(html => new Response(
      html.replaceAll(`nonce="${noncePlaceholder}"`, `nonce="${nonce}"`),
      response,
    ));
  }
}

export function createStaticServer({ root, commit, service, gateway }) {
  if (!/^[a-f0-9]{40}$/.test(commit) || !['console-v2', 'landing'].includes(service) || new URL(gateway).protocol !== 'https:') {
    throw new Error('Invalid static image release configuration');
  }
  root = resolve(root);
  // The in-container runtime preserves the Cloudflare worker's HTML handling.
  globalThis.HTMLRewriter = NonceRewriter;
  const origin = 'http://static.invalid';
  const landing = service === 'landing';
  const assetHeaders = securityHeaders.buildStaticSecurityHeaders().map(({ key, value }) => [key, value]);
  const links = landing ? [] : readFileSync(resolve(root, 'index.html'), 'utf8').match(/<link\s[^>]*>/g) ?? [];
  const fontOrigins = expression => [...new Set(links.filter(tag => expression.test(tag))
    .map(tag => tag.match(/\bhref="(https:\/\/[^"/]+)[/"]/)?.[1]).filter(Boolean))].join(',');
  const workerEnv = {
    FONT_STYLESHEET_ORIGINS: fontOrigins(/\brel="stylesheet"/),
    FONT_ASSET_ORIGINS: fontOrigins(/\brel="preconnect"[^>]*\bcrossorigin\b/),
    DEV_ORIGIN: origin,
    SUPABASE_URL: gateway,
    NONCE_PLACEHOLDER: noncePlaceholder,
    ASSETS: { fetch: asset },
  };
  function asset(request) {
    const pathname = new URL(request.url).pathname;
    const file = assetPath(root, pathname);
    const stats = file && statSync(file, { throwIfNoEntry: false });
    const headers = landing ? landingHeaders(root, pathname) : new Headers(assetHeaders);
    if (!stats?.isFile()) return new Response(null, { status: 404, headers });
    headers.set('Content-Type', media[extname(file)] ?? 'application/octet-stream');
    headers.set('Content-Length', String(stats.size));
    const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(file));
    return new Response(body, { headers });
  }

  async function respond(req) {
    const errorHeaders = (extra = {}) => {
      const headers = new Headers(assetHeaders);
      headers.set('Cache-Control', 'no-store');
      for (const [key, value] of Object.entries(extra)) headers.set(key, value);
      return headers;
    };
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      return new Response(null, { status: 400, headers: errorHeaders() });
    }
    const url = new URL(origin + req.url);
    const method = req.method;
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response(null, { status: 405, headers: errorHeaders({ Allow: 'GET, HEAD' }) });
    }
    if (url.pathname === '/__masarx_health') {
      return new Response(method === 'HEAD' ? null : JSON.stringify({ commit, service }), {
        headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
      });
    }
    if (!landing) {
      const headers = new Headers(req.headers);
      // File-like requests still get the worker's HTML policy if the file exists.
      if (extname(url.pathname)) {
        headers.delete('Accept');
        headers.delete('Sec-Fetch-Mode');
      }
      return worker.fetch(new Request(url, { method, headers }), workerEnv);
    }
    const decodedPath = decodeURIComponent(url.pathname);
    const route = landingRoute(decodedPath);
    if (route.redirect) {
      const headers = landingHeaders(root, decodedPath);
      headers.set('Location', route.redirect + url.search);
      return new Response(null, { status: 301, headers });
    }
    url.pathname = route.pathname;
    return asset(new Request(url, { method }));
  }

  return createServer(async (req, res) => {
    try {
      const response = await respond(req);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res);
      else res.end();
    } catch (error) {
      if (res.headersSent) res.destroy();
      else res.writeHead(error instanceof URIError ? 400 : 500).end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const release = JSON.parse(readFileSync(new URL('./release.json', import.meta.url), 'utf8'));
  createStaticServer({ ...release, root: resolve('public') }).listen(Number(process.env.PORT || 8080), '0.0.0.0');
}
