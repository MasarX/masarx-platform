const { surfaces } = require('../../../config/ci/deploy-surfaces.json');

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
