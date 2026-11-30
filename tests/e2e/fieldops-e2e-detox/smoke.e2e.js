const { execFileSync } = require('node:child_process');
const { by, device, element, waitFor } = require('detox');
const { nativeCase } = require('./native-case-evidence.cjs');

function androidShell(command) {
  return execFileSync('adb', ['-s', device.id, 'shell', command], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function systemThemeEvidence() {
  const app = process.env.NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS;
  expect(app).toMatch(/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/);
  // The signed APK is non-debuggable. Read only the theme key through the disposable emulator.
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const hasTable = "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='kv_store';";
  const theme = "SELECT COALESCE(MAX(CASE value_json WHEN '\"system\"' THEN 'system' " +
    "WHEN '\"light\"' THEN 'light' WHEN '\"dark\"' THEN 'dark' ELSE 'unexpected' END), 'absent') " +
    "FROM kv_store WHERE key='theme_mode_v1';";
  const readTheme = [
    'set -e',
    'for directory in SQLite SQLite_masarx; do',
    '  db=/data/user/0/' + app + '/files/$directory/fieldops.db',
    '  [ -f "$db" ] || continue',
    '  tables=$(sqlite3 -readonly "$db" ' + quote(hasTable) + ')',
    '  if [ "$tables" != 0 ]; then exec sqlite3 -readonly "$db" ' + quote(theme) + '; fi',
    'done',
    'printf "%s\\n" absent',
  ].join('\n');
  const saved = androidShell('su 0 sh -c ' + quote(readTheme));
  const nightMode = /(?:^|\n)Night mode: ([a-z_]+)$/.exec(androidShell('cmd uimode night'))?.[1];
  return {
    storedThemeMode: /^(?:absent|system|light|dark|unexpected)$/.test(saved) ? saved : 'unknown',
    deviceNightMode: /^(?:auto|yes|no|custom_schedule|custom_bedtime|custom)$/.test(nightMode) ? nightMode : 'unknown',
  };
}

describe('FieldOps Android', () => {
  it('opens native sign-in on a clean launch with the system theme', () =>
    nativeCase('smoke', 'system-theme-launch', async stage => {
      stage('clean-system-theme-launch');
      await device.launchApp({ newInstance: true, delete: true });
      stage('native-sign-in', 'toBeVisible', 'mobile-signin-screen');
      await waitFor(element(by.id('mobile-signin-screen'))).toBeVisible().withTimeout(15_000);
      if (process.env.FIELDOPS_DETOX_RAW) {
        stage('theme-readback', undefined, 'mobile-signin-screen');
        const theme = systemThemeEvidence();
        stage('system-theme', 'toMatch', 'mobile-signin-screen', theme);
        expect(theme.storedThemeMode).toMatch(/^(?:absent|system)$/);
        expect(theme.deviceNightMode).not.toBe('unknown');
      }
    }));
});
