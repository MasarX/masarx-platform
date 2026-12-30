const { createEdgeDbJwt } = require('../../../scripts/ops/workspace/edge-db-jwt');

function createAuthenticatedAal2FixtureToken({ userId, email } = {}) {
  const secret = String(process.env.INTEGRATION_TEST_JWT_SECRET || '').trim();
  const subject = String(userId || '').trim();
  if (!secret || !subject) {
    throw new Error('INTEGRATION_TEST_JWT_SECRET and userId are required for the AAL2 fixture token');
  }
  return createEdgeDbJwt({
    secret,
    role: 'authenticated',
    subject,
    ttlSec: 3600,
    claims: { aal: 'aal2', ...(email ? { email: String(email) } : {}) },
  });
}

module.exports = { createAuthenticatedAal2FixtureToken };
