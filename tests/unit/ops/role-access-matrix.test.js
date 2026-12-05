const { readFileSync, statSync } = require('node:fs');
const path = require('node:path');
const { functions } = require('../../../config/edge/functions.json');

const root = path.resolve(__dirname, '../../..');
const doc = path.join(root, 'docs/security/role-access-matrix.md');
const markdown = readFileSync(doc, 'utf8');

test('every repo file linked from the access matrix exists', () => {
  const links = [...markdown.matchAll(/(?:\]\(|^\[[^\]\n]+\]:\s+)(\.\.?\/[^\s)#]+)/gm)];
  expect(links.length).toBeGreaterThan(0);
  for (const [, target] of links) {
    const file = path.resolve(path.dirname(doc), target);
    expect(path.relative(root, file).startsWith('..')).toBe(false);
    expect({ target, exists: statSync(file, { throwIfNoEntry: false })?.isFile() })
      .toEqual({ target, exists: true });
  }
});

test('the matrix names each required boundary and role', () => {
  const required = [
    'PostgREST schema exposure', 'GraphQL is disabled', 'Shipments and linked tables',
    '`anon`', '`authenticated`', '`service_role`', 'Tenant scope', 'Tenant roles and capabilities',
    '`ops_admin`', '`client_admin`', 'Platform scope', 'Client scope', 'Sender scope',
    'Manual review', 'Workflows', 'Webhooks', 'Labels', 'Storage buckets', 'Edge Function auth modes',
    '`public` and `api`', '`SECURITY DEFINER` effective EXECUTE ACL', 'PUBLIC EXECUTE', '#206',
    'Public-repository privacy scan disposition', 'Append-only migrations', 'privacy-check.cjs', '#300',
  ];
  for (const boundary of required) expect(markdown).toContain(boundary);
  for (const mode of new Set(functions.map(({ auth_mode }) => auth_mode))) {
    expect(markdown).toContain(`| \`${mode}\` |`);
  }
});
