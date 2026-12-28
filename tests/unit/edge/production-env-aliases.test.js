let shared;

beforeAll(async () => {
  shared = await import('../../../supabase/functions/_shared/mod.mjs');
});

afterEach(() => {
  delete globalThis.Deno;
});

test('production Edge functions do not accept generic URL aliases', () => {
  globalThis.Deno = { env: { get: key => ({
    EDGE_ENVIRONMENT: 'prod',
    SUPABASE_URL: 'https://stale.example.test',
    API_URL: 'https://stale-api.example.test',
    SUPABASE_ANON_KEY: 'synthetic-anon',
  }[key]) } };

  expect(shared.readEnv('EDGE_SUPABASE_URL', ['SUPABASE_URL', 'API_URL'])).toBe('');
  expect(shared.readEnv('EDGE_SUPABASE_ANON_KEY', ['SUPABASE_ANON_KEY'])).toBe('synthetic-anon');
});

test('local and CI Edge runtimes retain compatibility aliases', () => {
  globalThis.Deno = { env: { get: key => ({
    EDGE_ENVIRONMENT: 'dev',
    SUPABASE_URL: 'http://127.0.0.1:54321',
  }[key]) } };

  expect(shared.readEnv('EDGE_SUPABASE_URL', ['SUPABASE_URL', 'API_URL'])).toBe('http://127.0.0.1:54321');
});
