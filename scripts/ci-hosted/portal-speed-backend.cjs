'use strict';
const { createServer } = require('node:http');

function createPortalSpeedBackend() {
  const unexpected = [];

  return createServer((request, response) => {
    const { method, url } = request;
    if (method === 'GET' && url === '/healthz') {
      response.writeHead(200).end();
      return;
    }
    response.setHeader('content-type', 'application/json');
    // The anonymous tracking page only reads the public form configuration.
    if (method === 'POST' && url === '/rest/v1/rpc/public_tracking_config_v1') {
      response.end(JSON.stringify({ resource_key: 'shipments', filter_key: 'tracking_number' }));
      return;
    }
    if (method === 'GET' && url === '/__unexpected') {
      response.end(JSON.stringify({ unexpected }));
      return;
    }
    const target = url.startsWith('/') ? `http://127.0.0.1${url}` : url;
    const pathname = URL.parse(target)?.pathname ?? '';
    unexpected.push({ method, pathname });
    response.writeHead(404).end(JSON.stringify({ message: 'Unexpected Portal speed fixture request' }));
  });
}

if (require.main === module) {
  createPortalSpeedBackend().listen(54321, '127.0.0.1');
}

module.exports = { createPortalSpeedBackend };
