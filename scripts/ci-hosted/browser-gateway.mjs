// Playwright may answer intercepted OPTIONS itself and add CORS headers on fulfill.
// Check the gateway before sending a body or handing any response to Chromium.
const browserHeaders = /^(?:sec-.*|accept-encoding|accept-language|connection|content-length|host|origin|referer|user-agent)$/;

export function checkGatewayOrigin(allowed, origin) {
  // These cross-origin Supabase and Landing fetches use no ambient credentials.
  if (allowed !== origin && allowed !== '*') throw new Error('Gateway origin denied');
}

export async function gatewayPreflight(req, origin) {
  const headers = req.headers();
  if (headers.origin !== origin || headers.cookie) throw new Error('Unexpected gateway request');
  const names = Object.keys(headers).filter(name => !browserHeaders.test(name)
    && !(name === 'accept' && /^(?:\*\/\*|application\/json)$/.test(headers[name]))).sort();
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
  return Object.fromEntries(names.map(name => [name, headers[name]]));
}

export async function forwardGateway(route, origin, timeout) {
  await gatewayPreflight(route.request(), origin);
  // Playwright only intercepts the first hop of a redirect chain.
  const response = await route.fetch({ maxRedirects: 0, timeout });
  if (response.status() >= 300 && response.status() < 400) throw new Error('Gateway redirect');
  checkGatewayOrigin(response.headers()['access-control-allow-origin'], origin);
  await route.fulfill({ response });
}
