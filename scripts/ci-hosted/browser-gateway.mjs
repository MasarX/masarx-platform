// Playwright may answer intercepted OPTIONS itself and add CORS headers on fulfill.
// Check the gateway before sending a body or handing any response to Chromium.
const browserHeaders = /^(?:sec-.*|accept-encoding|accept-language|connection|content-length|host|origin|referer|user-agent)$/;

export function checkGatewayOrigin(allowed, origin) {
  // These cross-origin Supabase and Landing fetches use no ambient credentials.
  if (allowed !== origin && allowed !== '*') throw new Error('Gateway origin denied');
}

export async function gatewayPreflight(req, origin) {
  const headers = req.headers();
  if (headers.origin !== origin || 'cookie' in headers || 'cookie2' in headers) throw new Error('Unexpected gateway request');
  const explicit = Object.keys(headers).filter(name => !browserHeaders.test(name));
  const names = explicit.filter(name => !(name === 'accept' && /^(?:\*\/\*|application\/json)$/.test(headers[name]))).sort();
  const method = req.method();
  const preflight = { origin, 'access-control-request-method': method };
  if (names.length) preflight['access-control-request-headers'] = names.join(',');
  const response = await fetch(req.url(), {
    method: 'OPTIONS', headers: preflight, redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  checkGatewayOrigin(response.headers.get('access-control-allow-origin'), origin);
  const tokens = name => (response.headers.get(name) ?? '').split(',').map(value => value.trim());
  const methods = tokens('access-control-allow-methods');
  const allowed = tokens('access-control-allow-headers').map(name => name.toLowerCase());
  if (!response.ok || !(methods.includes(method) || methods.includes('*'))
    || names.some(name => !allowed.includes(name) && (name === 'authorization' || !allowed.includes('*')))) {
    throw new Error('Gateway preflight denied');
  }
  return Object.fromEntries(explicit.map(name => [name, headers[name]]));
}

export async function forwardGateway(route, origin, timeout) {
  const req = route.request();
  const headers = await gatewayPreflight(req, origin);
  // route.fetch shares the browser cookie jar, even when the page omitted credentials.
  const response = await fetch(req.url(), {
    method: req.method(), headers: { ...headers, origin }, body: req.postDataBuffer(),
    credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(timeout),
  });
  try {
    if (response.status >= 300 && response.status < 400) throw new Error('Gateway redirect');
    checkGatewayOrigin(response.headers.get('access-control-allow-origin'), origin);
    // Fetch decodes the payload. Let Playwright frame those bytes without setting cookies.
    const reply = new Headers(response.headers);
    for (const name of ['set-cookie', 'set-cookie2', 'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']) {
      reply.delete(name);
    }
    await route.fulfill({ status: response.status, headers: Object.fromEntries(reply), body: Buffer.from(await response.arrayBuffer()) });
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
}
