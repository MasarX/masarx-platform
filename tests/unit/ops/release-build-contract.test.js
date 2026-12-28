const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildFieldopsSecurityHeaders,
  buildStaticSecurityHeaders,
} = require('../../../apps/shared/security-headers.js');
const { materializeConsoleV2Headers } = require('../../../scripts/deploy/release-build.cjs');

function expectedHeaders({ fieldops, supabaseUrl, trustedExternalDataOrigins, mapTileOrigins }) {
  const staticHeaders = buildStaticSecurityHeaders().map(({ key, value }) => `  ${key}: ${value}`);
  const rules = ['/*', ...staticHeaders];
  if (fieldops) {
    const headers = buildFieldopsSecurityHeaders({ supabaseUrl, trustedExternalDataOrigins, mapTileOrigins })
      .filter(({ key, value }) => !staticHeaders.includes(`  ${key}: ${value}`));
    rules.push('', '/fieldops/*', '  ! Permissions-Policy', '  ! Cache-Control',
      ...headers.map(({ key, value }) => `  ${key}: ${value}`));
  }
  return `${rules.join('\n')}\n`;
}

test.each([
  ['', ''],
  ['https://Tiles.Example.com/,https://tiles.example.com', 'https://Trusted.Example.com/path,https://trusted.example.com'],
  ['https://map.example.com,not-an-origin,http://localhost:3000', 'https://trusted.example.com,https://trusted.example.com/'],
])('materializes FieldOps headers byte-for-byte through shared origin normalization (%#)', (mapTileOrigins, trustedExternalDataOrigins) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-build-headers-'));
  const previous = {
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_UI_MAP_TILE_ORIGINS: process.env.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS,
    NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS: process.env.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS,
  };
  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://Example.Supabase.co/';
    process.env.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS = mapTileOrigins;
    process.env.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS = trustedExternalDataOrigins;
    materializeConsoleV2Headers(root, true);
    expect(fs.readFileSync(path.join(root, '_headers'), 'utf8')).toBe(expectedHeaders({
      fieldops: true,
      supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL.trim(),
      trustedExternalDataOrigins,
      mapTileOrigins,
    }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('materializes staging headers without the DEV-only FieldOps route', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-build-static-'));
  try {
    materializeConsoleV2Headers(root, false);
    expect(fs.readFileSync(path.join(root, '_headers'), 'utf8')).toBe(expectedHeaders({ fieldops: false }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
