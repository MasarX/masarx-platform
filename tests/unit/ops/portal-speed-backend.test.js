const { once } = require('node:events');
const { promisify } = require('node:util');
const { createPortalSpeedBackend } = require('../../../scripts/ci-hosted/portal-speed-backend.cjs');

test('records only the method and pathname of unexpected Portal speed fixture requests', async () => {
  const server = createPortalSpeedBackend();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const configRpc = '/rest/v1/rpc/public_tracking_config_v1';
    const unknownRpc = '/rest/v1/rpc/unknown_rpc_v1';
    const readUnexpected = async () => {
      const response = await fetch(`${origin}/__unexpected`);
      expect(response.status).toBe(200);
      return response.json();
    };

    expect((await fetch(`${origin}/healthz`)).status).toBe(200);
    const config = await fetch(`${origin}${configRpc}`, { method: 'POST' });
    expect(config.status).toBe(200);
    expect(await config.json()).toEqual({ resource_key: 'shipments', filter_key: 'tracking_number' });
    expect(await readUnexpected()).toEqual({ unexpected: [] });

    const unsupportedRequests = [
      [`${unknownRpc}?example=omit-query`, {
        method: 'POST', headers: { 'x-fixture-example': 'omit-header' }, body: 'omit-body',
      }],
      [unknownRpc, { method: 'POST' }],
      [configRpc, { method: 'OPTIONS' }],
      [`${configRpc}?extra=omit-query`, { method: 'POST' }],
    ];
    for (const [path, options] of unsupportedRequests) {
      const response = await fetch(`${origin}${path}`, options);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ message: 'Unexpected Portal speed fixture request' });
    }

    expect(await readUnexpected()).toEqual({ unexpected: [
      { method: 'POST', pathname: unknownRpc },
      { method: 'POST', pathname: unknownRpc },
      { method: 'OPTIONS', pathname: configRpc },
      { method: 'POST', pathname: configRpc },
    ] });
  } finally {
    await promisify(server.close.bind(server))();
  }
});
