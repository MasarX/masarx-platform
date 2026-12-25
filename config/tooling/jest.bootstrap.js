const { loadEnv } = require('../../scripts/utils/load-env');
const { attachPoolErrorGuard } = require('../../scripts/utils/pg-pool-guard');

// Load env for integration tests (DATABASE_URL, SUPABASE_URL, etc.)
loadEnv();
attachPoolErrorGuard();


// Do not retry failing Jest tests; surface failures deterministically on the first attempt.

