const { loadEnv } = require('../../scripts/utils/load-env');
const { attachPoolErrorGuard } = require('../../scripts/utils/pg-pool-guard');

// Load env for integration tests (DATABASE_URL, SUPABASE_URL, etc.)
loadEnv();
attachPoolErrorGuard();

// Keep long-running integration tests reasonable
jest.setTimeout(Number(process.env.JEST_TIMEOUT || 90000));

require('../../scripts/ci-hosted/test-selection-guard.cjs').guardJestRetries(globalThis);

