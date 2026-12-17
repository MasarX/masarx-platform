const { surfaces, utility_environments: utilityEnvironments = [] } = require('../../../config/ci/deploy-surfaces.json');

const PRIVATE_IDENTIFIER_KEYS = [
  'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID',
  'VERCEL_ORG_ID',
  'VERCEL_PROJECT_ID_CONSOLE',
  'VERCEL_PROJECT_ID_PORTAL',
];

test.each([
  ['landing', ['CLOUDFLARE_ACCOUNT_ID']],
  ['console', ['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID_CONSOLE']],
  ['portal', ['VERCEL_ORG_ID', 'VERCEL_PROJECT_ID_PORTAL']],
  ['api_ingress', ['CLOUDFLARE_ACCOUNT_ID']],
])('%s classifies private hosting identifiers as secrets', (surfaceId, names) => {
  const surface = surfaces.find(({ surface_id }) => surface_id === surfaceId);
  for (const name of names) {
    expect(surface.allowed_secret_keys).toContain(name);
    expect(surface.allowed_var_keys).not.toContain(name);
    expect(surface.preview.required_preview_secret_keys).toContain(name);
    expect(surface.preview.required_preview_var_keys).not.toContain(name);
  }
});

test('console dev and stg stages keep Console V2 account ID in secrets only', () => {
  const consoleSurface = surfaces.find(({ surface_id }) => surface_id === 'console');
  for (const stage of ['dev', 'stg']) {
    expect(consoleSurface.allowed_secret_keys_by_stage[stage]).toContain('CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID');
    expect(consoleSurface.allowed_var_keys_by_stage[stage]).not.toContain('CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID');
  }
});

test('no surface stage or utility environment allows private hosting identifiers as variables', () => {
  for (const surface of surfaces) {
    const varLists = [
      surface.allowed_var_keys || [],
      ...Object.values(surface.allowed_var_keys_by_stage || {}),
    ];
    for (const list of varLists) {
      for (const name of PRIVATE_IDENTIFIER_KEYS) {
        expect(list).not.toContain(name);
      }
    }
  }
  for (const utilEnv of utilityEnvironments) {
    for (const name of PRIVATE_IDENTIFIER_KEYS) {
      expect(utilEnv.allowed_var_keys || []).not.toContain(name);
    }
  }
});
