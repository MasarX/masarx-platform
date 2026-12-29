const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('browser and invitation password checks use the Supabase Auth minimum', () => {
  const policy = read('packages/config/src/auth-policy.ts');
  const minimum = Number(policy.match(/AUTH_PASSWORD_MINIMUM_LENGTH\s*=\s*(\d+)/)?.[1]);
  const maxBytes = Number(policy.match(/AUTH_PASSWORD_MAX_BYTES\s*=\s*(\d+)/)?.[1]);
  const authConfig = read('supabase/config.toml');
  const configuredMinimum = Number(authConfig.match(/^minimum_password_length\s*=\s*(\d+)$/m)?.[1]);

  expect(minimum).toBeGreaterThan(0);
  expect(maxBytes).toBeGreaterThan(minimum);
  expect(configuredMinimum).toBe(minimum);

  const inviteRoute = read('apps/console/app/auth/invite-confirm/route.ts');
  const setPassword = read('apps/console-v2/src/modules/auth/SetPassword.tsx');
  expect(inviteRoute).toContain('AUTH_PASSWORD_MINIMUM_LENGTH');
  expect(inviteRoute).toContain('AUTH_PASSWORD_MAX_BYTES');
  expect(setPassword).toContain('AUTH_PASSWORD_MINIMUM_LENGTH');
  expect(setPassword).toContain('AUTH_PASSWORD_MAX_BYTES');
  expect(inviteRoute).not.toMatch(/minlength="12"|length\s*<\s*12|byteLength\([^)]*\)\s*>\s*72/);
  expect(setPassword).not.toMatch(/MIN_LENGTH\s*=|MAX_BYTES\s*=/);
});

test('server-side invitation migrations retain the same minimum contract', () => {
  const policy = read('packages/config/src/auth-policy.ts');
  const minimum = Number(policy.match(/AUTH_PASSWORD_MINIMUM_LENGTH\s*=\s*(\d+)/)?.[1]);
  for (const migration of [
    'supabase/migrations/202610201230_tenant_user_invite_v1.sql',
    'supabase/migrations/20261226155600_tenant_user_invite_unused_login_v1.sql',
  ]) {
    const checks = [...read(migration).matchAll(/length\(p_new_password\)\s*<\s*(\d+)/g)].map((match) => Number(match[1]));
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((value) => value === minimum)).toBe(true);
  }
});
