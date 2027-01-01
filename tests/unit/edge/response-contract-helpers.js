const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRACE_ID = /^[0-9a-f]{32}$/i;

function expectEdgeEnvelope(body, expected) {
  expect(body).toMatchObject(expected);
  expect(body.correlation_id).toMatch(UUID);
  expect(body.request_id).toMatch(UUID);
  expect(body.trace_id).toMatch(TRACE_ID);
  return body;
}

function expectEdgeError(body, code, extra = {}) {
  return expectEdgeEnvelope(body, { ok: false, error: { code }, ...extra });
}

module.exports = { expectEdgeEnvelope, expectEdgeError, UUID, TRACE_ID };
