const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.resolve(__dirname, '../../../scripts/deploy/materialize-runtime-config.cjs');

function run(surface, root, env = {}) {
  return spawnSync(process.execPath, [script, surface, root], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_target',
      LANDING_SITE_URL: 'https://stg.landing.example.test',
      ...env,
    },
  });
}

test('materializes immutable frontend markers for the target environment', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-config-'));
  try {
    const file = path.join(root, 'asset.js');
    fs.writeFileSync(file, 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co sb_publishable_runtime_placeholder https://landing.runtime.invalid');
    const result = run('landing', root);
    expect(result.status).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(
      'https://abcdefghijklmnopqrst.supabase.co sb_publishable_target https://stg.landing.example.test',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fails closed when the downloaded surface has no runtime markers', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-config-'));
  try {
    fs.writeFileSync(path.join(root, 'asset.js'), 'immutable output');
    const result = run('console', root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/No runtime markers found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
