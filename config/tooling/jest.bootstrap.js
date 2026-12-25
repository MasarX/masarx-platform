const { loadEnv } = require('../../scripts/utils/load-env');
const { attachPoolErrorGuard } = require('../../scripts/utils/pg-pool-guard');

// Load env for integration tests (DATABASE_URL, SUPABASE_URL, etc.)
loadEnv();
attachPoolErrorGuard();


require('../../scripts/ci-hosted/test-selection-guard.cjs').guardJestRetries(globalThis);

