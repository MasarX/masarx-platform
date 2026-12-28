const { execFileSync, spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Client } = require('pg');
const { DOMParser } = require('@xmldom/xmldom');
const { by, device, element, waitFor } = require('detox');
const { connection, fixtureDirectory, reason, seedHubPickup } = require('../../../scripts/ci-hosted/fieldops-fixture.cjs');
const { nativeCase } = require('./native-case-evidence.cjs');
const { readAndroidWindowHierarchy } = require('./android-window-hierarchy.cjs');

const visible = matcher => waitFor(element(matcher)).toBeVisible().withTimeout(15_000);
function readAndroidNodeBounds(testId) {
  const hierarchy = new DOMParser().parseFromString(readAndroidWindowHierarchy(), 'application/xml');
  const controls = Array.from(hierarchy.getElementsByTagName('node'))
    .filter(node => node.getAttribute('resource-id') === testId);
  if (controls.length !== 1) return { bounds: null, hierarchy };
  const bounds = controls[0].getAttribute('bounds') ?? '';
  const coords = bounds.match(/-?\d+/g)?.map(Number);
  if (coords?.length !== 4) return { bounds: null, hierarchy };
  const [left, top, right, bottom] = coords;
  return { bounds: right > left && bottom > top ? bounds : null, hierarchy };
}

function waitForAndroidBoundsToSettle(testId, timeoutMs = 5_000) {
  // Detox's Android scroll helper can return while OverScroller is still flinging, causing Android
  // ScrollView.onInterceptTouchEvent to swallow the next tap. Wait for identical consecutive bounds.
  const deadline = Date.now() + timeoutMs;
  let previous = null;
  let lastObserved = null;
  let samples = 0;
  while (samples < 2 || Date.now() < deadline) {
    const { bounds: current, hierarchy } = readAndroidNodeBounds(testId);
    samples += 1;
    if (current !== null && current === previous) return hierarchy;
    previous = current;
    lastObserved = current;
  }
  throw new Error(
    `Android view "${testId}" bounds did not settle within ${timeoutMs}ms (last=${lastObserved ?? 'missing'})`,
  );
}

async function scrollTo(matcher, stage, name, testId) {
  stage(name, 'toBeVisible', testId);
  try {
    // Skip scrolling and OverScroller settle dumps when the control is already on screen.
    await waitFor(element(matcher)).toBeVisible().withTimeout(250);
    return null;
  } catch {
    // Control is off screen; fall through to the scroll path below.
  }
  stage(name, 'toExist', testId);
  await waitFor(element(matcher)).toExist().withTimeout(15_000);
  stage(name, 'toBeVisible', testId);
  await waitFor(element(matcher)).toBeVisible()
    .whileElement(by.type('android.widget.ScrollView').withDescendant(matcher)).scroll(120, 'down');
  if (testId) {
    stage(`${name}-settled`, 'toBe', testId);
    return waitForAndroidBoundsToSettle(testId);
  }
  return null;
}
const startShiftId = 'mobile-v2-start-driver-shift';
const startShift = by.id(startShiftId);
const isStartShiftNode = node => node.getAttribute('resource-id') === startShiftId;
const themeKeys = ['light', 'dark', 'hivis'];
const permittedDisplayPolicy = {
  enabled: true,
  allow_theme_select: true,
  allowed_themes: ['system', 'light', 'dark'],
  default_theme: 'system',
};
const forcedLightDisplayPolicy = {
  enabled: true,
  allow_theme_select: false,
  allowed_themes: ['light'],
  default_theme: 'light',
};
const forcedDarkDisplayPolicy = {
  enabled: true,
  allow_theme_select: false,
  allowed_themes: ['dark'],
  default_theme: 'dark',
};
const shellThemeId = theme => `mobile-v2-shell-theme-${theme}`;
const appBarThemeId = theme => `mobile-v2-appbar-theme-${theme}`;
const themeOptionId = theme => `mobile-v2-theme-option-${theme}`;

function expectAndroidControlEnabled(matches, expected) {
  // React Native Pressable exposes disabled on the accessibility node. Detox reads View.isEnabled.
  const hierarchy = new DOMParser().parseFromString(readAndroidWindowHierarchy(), 'application/xml');
  const controls = Array.from(hierarchy.getElementsByTagName('node')).filter(matches);
  expect(controls.length).toBe(1);
  expect(controls[0].getAttribute('enabled')).toBe(String(expected));
}

function matchesAndroidThemeSelection(hierarchy, selectedTheme, availableThemes) {
  const nodes = Array.from(hierarchy.getElementsByTagName('node'));
  return themeKeys.every(key => {
    const id = themeOptionId(key);
    const matches = nodes.filter(node => node.getAttribute('resource-id') === id);
    if (availableThemes.includes(key)) {
      return matches.length === 1 && matches[0].getAttribute('selected') === String(key === selectedTheme);
    }
    return matches.length === 0;
  });
}

function expectAndroidThemeSelection(selectedTheme, availableThemes, settledHierarchy = null) {
  // Dark and Hi-Vis both map to native dark appearance; verify selected state per V2 theme pill.
  if (settledHierarchy && matchesAndroidThemeSelection(settledHierarchy, selectedTheme, availableThemes)) {
    return;
  }
  const hierarchy = new DOMParser().parseFromString(readAndroidWindowHierarchy(), 'application/xml');
  const nodes = Array.from(hierarchy.getElementsByTagName('node'));
  for (const key of themeKeys) {
    const id = themeOptionId(key);
    const matches = nodes.filter(node => node.getAttribute('resource-id') === id);
    if (availableThemes.includes(key)) {
      expect(matches.length).toBe(1);
      expect(matches[0].getAttribute('selected')).toBe(String(key === selectedTheme));
    } else {
      expect(matches.length).toBe(0);
    }
  }
}
// Android's label matcher also finds the TextView inside each navigation tab.
const tab = label => by.label(label).and(by.type('com.facebook.react.views.view.ReactViewGroup'));
const more = tab('More');
const route = tab('Route');
const emulatorPosition = { latitude: 37.4193, longitude: -122.0808 };

function locationProviders() {
  const dump = spawnSync('adb', ['-s', device.id, 'shell', 'dumpsys', 'location'], { encoding: 'utf8' });
  if (dump.status !== 0) return { available: false };

  return Object.fromEntries(['gps', 'fused'].map(provider => {
    // API 35 LocationProviderManager.dump nests last location and target service under each provider.
    const section = new RegExp(`^([ \\t]*)${provider} provider(?: \\[mock\\])?:\\r?\\n((?:\\1[ \\t]+[^\\r\\n]*\\r?\\n)*)`, 'm');
    const block = section.exec(dump.stdout)?.[2] ?? '';
    const last = /^[ \t]*last location=(.+)$/m.exec(block)?.[1].trim();
    const fix = /^Location\[\S+ (-?\d+\.\d+),(-?\d+\.\d+)(?: hAcc=(\d+(?:\.\d+)?))? /.exec(last ?? '');
    const targetService = /^[ \t]*target service=(.+)$/m.exec(block)?.[1];
    const service = targetService?.includes('com.google.android.gms/') ? 'google-play-services'
      : targetService ? 'other' : 'unreported';
    if (!fix) return [provider, { service, lastFix: last === 'null' ? 'none' : 'unavailable' }];
    const isFixture = Math.abs(Number(fix[1]) - emulatorPosition.latitude) <= 0.000001
      && Math.abs(Number(fix[2]) - emulatorPosition.longitude) <= 0.000001;
    return [provider, {
      service,
      lastFix: isFixture ? 'fixture' : 'other',
      accuracyM: fix[3] === undefined ? null : Number(fix[3]),
      ...(isFixture && emulatorPosition),
    }];
  }));
}

function screenCenter({ x, y, width, height }) {
  expect([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0).toBe(true);
  return [Math.round(x + width / 2), Math.round(y + height / 2)];
}

function tapScreenCenter(frame) {
  execFileSync('adb', ['-s', device.id, 'shell', 'input', 'tap', ...screenCenter(frame).map(String)]);
}

function foregroundPermissionGrants() {
  const app = process.env.NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS;
  const state = execFileSync('adb', ['-s', device.id, 'shell', 'dumpsys', 'package', app], { encoding: 'utf8' });
  return Object.fromEntries(['COARSE', 'FINE'].map(level => {
    const permission = new RegExp(`^[ \\t]*android\\.permission\\.ACCESS_${level}_LOCATION: granted=(true|false)\\b`, 'm');
    const grant = permission.exec(state)?.[1];
    return [level.toLowerCase(), grant === undefined ? 'unavailable' : grant === 'true'];
  }));
}

function allowForegroundLocation(instrument, helper, locationEvidence) {
  const output = execFileSync('adb', [...instrument, '-e', 'mode', 'permission-bounds', helper],
    { encoding: 'utf8' });
  locationEvidence.permissionPrompt = /^INSTRUMENTATION_RESULT: fieldops_location=(permission-(?:visible|window-missing|control-missing|control-not-interactable|automation-error))\r?$/m
    .exec(output)?.[1] ?? 'unavailable';
  if (locationEvidence.permissionPrompt !== 'permission-visible') {
    locationEvidence.permissionsAtPromptFailure = foregroundPermissionGrants();
  }
  expect(locationEvidence.permissionPrompt === 'permission-visible').toBe(true);
  const namespaceDiffers = /^INSTRUMENTATION_RESULT: fieldops_permission_namespace_differs=(true|false)\r?$/m
    .exec(output)?.[1];
  locationEvidence.permissionNamespaceDiffers = namespaceDiffers === undefined ? 'unavailable' : namespaceDiffers === 'true';
  const bounds = /^INSTRUMENTATION_RESULT: fieldops_permission_bounds=(-?\d+(?:,-?\d+){3})\r?$/m
    .exec(output)?.[1].split(',').map(Number) ?? [];
  expect(bounds.length).toBe(4);
  const [left, top, right, bottom] = bounds;
  tapScreenCenter({ x: left, y: top, width: right - left, height: bottom - top });
}

async function signIn(driver, stage, home = more) {
  const email = by.id('mobile-signin-email');
  stage('password-form', 'toBeVisible', 'mobile-signin-email');
  await visible(email);
  stage('enter-email', 'replaceText', 'mobile-signin-email');
  await element(email).replaceText(driver.email);
  stage('enter-password', 'replaceText', 'mobile-signin-password');
  await element(by.id('mobile-signin-password')).replaceText(driver.password);
  stage('submit-sign-in', 'tap', 'mobile-signin-submit');
  await element(by.id('mobile-signin-submit')).tap();
  stage('signed-in-shell', 'toBeVisible');
  await visible(home);
}

async function writes(organizationId, driver) {
  const db = new Client({
    connectionString: connection().DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000,
  });
  await db.connect();
  try {
    const { rows: [result] } = await db.query(`
      WITH devices AS (
        SELECT id FROM public.user_devices WHERE organization_id = $1 AND user_id = $2
      )
      SELECT
        (SELECT count(*)::int FROM devices) AS devices,
        (SELECT count(*)::int FROM public.ops_sessions
          WHERE organization_id = $1 AND actor_user_id = $2) AS sessions,
        (SELECT count(*)::int FROM public.ops_sessions
          WHERE organization_id = $1 AND actor_user_id = $2 AND device_id IN (SELECT id FROM devices)
            AND session_type = 'driver_shift' AND closed_at IS NULL) AS active_shift,
        (SELECT count(*)::int FROM public.ops_sessions
          WHERE organization_id = $1 AND actor_user_id = $2 AND device_id IN (SELECT id FROM devices)
            AND session_type = 'driver_shift' AND status = 'closed' AND closed_at IS NOT NULL) AS closed_shift,
        (SELECT count(*)::int FROM public.location_pings
          WHERE organization_id = $1 AND actor_user_id = $2) AS locations,
        (SELECT count(*)::int FROM public.location_pings
          WHERE organization_id = $1 AND actor_user_id = $2 AND device_id IN (SELECT id FROM devices)
            AND route_run_id = $3 AND route_stop_id = $4) AS route_location,
        (SELECT count(*)::int FROM public.scan_events
          WHERE organization_id = $1 AND actor_user_id = $2) AS scans,
        (SELECT count(*)::int FROM public.scan_events
          WHERE organization_id = $1 AND actor_user_id = $2 AND route_stop_id = $4
            AND scan_type = 'stop_parcel' AND barcode = $5 AND metadata->>'scan_reason_code' = $6
            AND metadata->>'scan_input_mode' = 'manual_entry') AS parcel_scan,
        (SELECT count(*)::int FROM public.scan_events
          WHERE organization_id = $1 AND actor_user_id = $2 AND route_run_id = $3 AND route_stop_id = $4
            AND device_id IN (SELECT id FROM devices) AND scan_type = 'stop_parcel' AND barcode = $7
            AND metadata->>'scan_input_mode' = 'scanner' AND metadata->>'scan_reason_code' IS NULL) AS scanner_scan`,
    [organizationId, driver.id, driver.routeRunId, driver.routeStopId, driver.parcels[0].barcode, reason,
      driver.parcels[1]?.barcode ?? null]);
    return result;
  } finally {
    await db.end();
  }
}

async function withTenantDisplayPolicy(organizationId, action) {
  const db = new Client({
    connectionString: connection().DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000,
  });
  await db.connect();
  try {
    const { rows: [prior] } = await db.query(`
      SELECT s.scope_type, s.cached_value, sv.schema_version
        FROM public.settings s
        JOIN public.settings_versions sv
          ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
       WHERE s.category = 'device_policy'
         AND ((s.scope_type = 'tenant' AND s.scope_id = $1) OR (s.scope_type = 'global' AND s.scope_id IS NULL))
       ORDER BY (s.scope_type = 'tenant') DESC
       LIMIT 1`, [organizationId]);
    expect(prior).toBeDefined();
    let settingsId = null;
    const temporaryVersions = [];
    const setDisplayPolicy = async (display, changeReason) => {
      const value = {
        ...prior.cached_value,
        display: { ...(prior.cached_value?.display ?? {}), ...display },
      };
      const { rows: [policy] } = await db.query(
        `SELECT settings_id, settings_version_id FROM public.upsert_settings_value_v1(
           'device_policy', 'tenant', $1, $2::jsonb, $3, $4
         )`,
        [organizationId, value, prior.schema_version, changeReason],
      );
      expect(policy).toBeDefined();
      settingsId = policy.settings_id;
      temporaryVersions.push(policy.settings_version_id);
      return policy;
    };
    try {
      return await action(setDisplayPolicy);
    } finally {
      if (temporaryVersions.length > 0) {
        if (prior.scope_type === 'tenant') {
          await db.query(
            `SELECT settings_id, settings_version_id FROM public.upsert_settings_value_v1(
               'device_policy', 'tenant', $1, $2::jsonb, $3, $4
             )`,
            [organizationId, prior.cached_value, prior.schema_version, 'Restore FieldOps CI tenant device_policy'],
          );
        } else {
          await db.query(
            'DELETE FROM public.settings WHERE id = $1 AND settings_version_id = ANY($2::uuid[])',
            [settingsId, temporaryVersions],
          );
          await db.query('DELETE FROM public.settings_versions WHERE id = ANY($1::uuid[])', [temporaryVersions]);
        }
      }
    }
  } finally {
    await db.end();
  }
}

async function expectMoreThemeState(selectedTheme, availableThemes, stage, prefix) {
  const shellId = shellThemeId(selectedTheme);
  stage(`${prefix}-shell-theme`, 'toBeVisible', shellId, selectedTheme);
  await visible(by.id(shellId));
  const appBarId = appBarThemeId(selectedTheme);
  stage(`${prefix}-appbar-theme`, 'toBeVisible', appBarId, selectedTheme);
  await visible(by.id(appBarId));
  const selectedId = themeOptionId(selectedTheme);
  const settledHierarchy = await scrollTo(by.id(selectedId), stage, `${prefix}-theme-option-${selectedTheme}`, selectedId);
  for (const key of themeKeys) {
    const optionId = themeOptionId(key);
    if (availableThemes.includes(key)) {
      stage(`${prefix}-option-visible-${key}`, 'toBeVisible', optionId, selectedTheme);
      await visible(by.id(optionId));
    } else {
      stage(`${prefix}-option-absent-${key}`, 'not.toExist', optionId, selectedTheme);
      await waitFor(element(by.id(optionId))).not.toExist().withTimeout(5_000);
    }
  }
  stage(`${prefix}-android-theme-selected`, 'toBe', selectedId, selectedTheme);
  expectAndroidThemeSelection(selectedTheme, availableThemes, settledHierarchy);
}

async function expectProofScreenTheme(driver, expectedTheme, stage, prefix) {
  stage(`${prefix}-open-route`, 'tap', undefined, expectedTheme);
  await visible(route);
  await element(route).tap();
  const stop = by.label(`Stop 1, ${driver.trackingNumber}`);
  stage(`${prefix}-assigned-stop`, 'toBeVisible', undefined, expectedTheme);
  await visible(stop);
  stage(`${prefix}-open-stop`, 'tap', undefined, expectedTheme);
  await element(stop).tap();
  const startDelivery = by.text(/^(?:Start delivery|Resume delivery · .+)$/);
  stage(`${prefix}-start-delivery-control`, 'toBeVisible', undefined, expectedTheme);
  await visible(startDelivery);
  stage(`${prefix}-open-proof`, 'tap', undefined, expectedTheme);
  await element(startDelivery).tap();
  stage(`${prefix}-proof-wizard`, 'toBeVisible', undefined, expectedTheme);
  await visible(by.text(/^Step 1 of \d+, .+$/));
  const shellId = shellThemeId(expectedTheme);
  stage(`${prefix}-proof-shell-theme`, 'toBeVisible', shellId, expectedTheme);
  await visible(by.id(shellId));
  const appBarId = appBarThemeId(expectedTheme);
  stage(`${prefix}-proof-hide-appbar`, 'not.toExist', appBarId, expectedTheme);
  await waitFor(element(by.id(appBarId))).not.toExist().withTimeout(5_000);
  stage(`${prefix}-exit-proof`, 'tap', undefined, expectedTheme);
  await element(by.label('Back')).tap();
  stage(`${prefix}-returned-to-stop`, 'toBeVisible', undefined, expectedTheme);
  await visible(startDelivery);
}

async function relaunchPreservingAppData(expectedTheme, stage, prefix, beforeLaunch) {
  stage(`${prefix}-terminate-app`, undefined, undefined, expectedTheme);
  await device.terminateApp();
  if (beforeLaunch) {
    stage(`${prefix}-before-launch`, undefined, undefined, expectedTheme);
    await beforeLaunch();
  }
  stage(`${prefix}-relaunch-app`, undefined, undefined, expectedTheme);
  // The app was stopped before the policy callback. Avoid a second termination by Detox.
  await device.launchApp({ newInstance: false, delete: false });
  stage(`${prefix}-signed-in`, 'toBeVisible', undefined, expectedTheme);
  await visible(more);
  const shellId = shellThemeId(expectedTheme);
  stage(`${prefix}-shell-theme`, 'toBeVisible', shellId, expectedTheme);
  await visible(by.id(shellId));
}

describe('FieldOps Android disposable fixture', () => {
  let organizationId;
  let allowed;
  let denied;
  const fixtureCase = (name, title, action, driver = 'a') => it(title,
    () => nativeCase('fixture', name, async (stage, diagnostics, readRpcs) => {
      if (driver === 'b') {
        stage('enforce-attestation');
        await device.terminateApp();
        execFileSync(process.execPath, ['scripts/ci-hosted/fieldops-fixture.cjs', 'attestation', 'enforce']);
      }
      const needsLocationPrompt = name === 'route-location';
      if (needsLocationPrompt) {
        stage('reset-location-permissions');
        await device.resetAppState();
        // Detox grants runtime permissions when resetting Android. Restore the user's first-use prompt.
        for (const permission of ['ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION']) {
          execFileSync('adb', ['-s', device.id, 'shell', 'pm', 'revoke', process.env.NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS,
            `android.permission.${permission}`]);
        }
      }
      stage('reset-app');
      await device.launchApp({ newInstance: true, delete: !needsLocationPrompt });
      stage('fresh-sign-in-screen', 'toBeVisible', 'mobile-signin-screen');
      await visible(by.id('mobile-signin-screen'));
      await action(stage, diagnostics, readRpcs);
    }, { driver, drivers: [allowed, denied] }));

  beforeAll(() => {
    const fixture = JSON.parse(readFileSync(join(fixtureDirectory(), 'fieldops-fixture.json'), 'utf8'));
    organizationId = fixture.organizationId;
    [allowed, denied] = fixture.drivers;
  });

  fixtureCase('register-device', 'registers the Android device with enforcement off', async stage => {
    stage('registration-baseline', 'toBe');
    const baseline = await writes(organizationId, allowed);
    expect(baseline.devices).toBe(0);
    await signIn(allowed, stage);
    stage('open-more', 'tap');
    await element(more).tap();
    await scrollTo(startShift, stage, 'registered-device-control', 'mobile-v2-start-driver-shift');
    stage('registered-device-enabled', 'toBe', 'mobile-v2-start-driver-shift');
    expectAndroidControlEnabled(isStartShiftNode, true);
    stage('registration-readback', 'toBe');
    expect((await writes(organizationId, allowed)).devices).toBe(1);
  });

  fixtureCase('driver-shift', 'persists shift start and end with enforcement off', async stage => {
    await signIn(allowed, stage);
    stage('shift-baseline');
    const baseline = await writes(organizationId, allowed);
    stage('open-more', 'tap');
    await element(more).tap();
    await scrollTo(startShift, stage, 'start-shift-control', 'mobile-v2-start-driver-shift');
    stage('start-shift', 'tap', 'mobile-v2-start-driver-shift');
    await element(startShift).tap();
    stage('active-shift', 'toBeVisible');
    await visible(by.text(/^Shift active since .+$/));
    stage('shift-readback', 'toBe');
    expect((await writes(organizationId, allowed)).active_shift).toBe(baseline.active_shift + 1);

    const endShiftId = 'mobile-v2-end-driver-shift';
    const endShift = by.id(endShiftId);
    await scrollTo(endShift, stage, 'end-shift-control', endShiftId);
    stage('end-shift', 'tap', endShiftId);
    await element(endShift).tap();
    stage('shift-closed', 'toBeVisible');
    await visible(by.text('No open shift on this phone'));
    stage('shift-close-readback', 'toMatchObject');
    expect(await writes(organizationId, allowed)).toMatchObject({
      active_shift: baseline.active_shift,
      closed_shift: baseline.closed_shift + 1,
      sessions: baseline.sessions + 1,
    });
  });

  fixtureCase('route-location', 'persists the assigned route location with enforcement off', async (stage, diagnostics, readRpcs) => {
    await signIn(allowed, stage);
    stage('location-baseline');
    const baseline = await writes(organizationId, allowed);
    stage('emulator-location-services', 'toBe');
    const locationService = ['-s', device.id, 'shell', 'cmd', 'location'];
    execFileSync('adb', [...locationService, 'set-location-enabled', 'true']);
    expect(execFileSync('adb', [...locationService, 'is-location-enabled'], { encoding: 'utf8' }).trim()).toBe('true');
    stage('open-route', 'tap');
    await element(route).tap();
    stage('route-map-control', 'toBeVisible');
    await visible(by.label('Open route map'));
    stage('open-route-map', 'tap');
    await element(by.label('Open route map')).tap();
    const saveLocationLabel = 'Save current location';
    const saveLocation = element(by.label(saveLocationLabel)).atIndex(0);
    stage('save-location-control', 'toBeVisible');
    await waitFor(saveLocation).toBeVisible().withTimeout(15_000);
    const packages = spawnSync('adb', ['-s', device.id, 'shell', 'pm', 'list', 'packages', 'com.google.android.gms'],
      { encoding: 'utf8' });
    diagnostics.location = {
      googlePlayServices: packages.status === 0
        ? /^package:com\.google\.android\.gms\r?$/m.test(packages.stdout) : 'unavailable',
      beforeFix: locationProviders(),
    };
    stage('location-permissions-before-save', 'toEqual');
    diagnostics.location.permissionsBeforeSave = foregroundPermissionGrants();
    expect(diagnostics.location.permissionsBeforeSave).toEqual({ coarse: false, fine: false });
    stage('save-location-enabled', 'toBe');
    const { frame } = await saveLocation.getAttributes();
    expect(frame).toBeDefined();
    const [x, y] = screenCenter(frame);
    expectAndroidControlEnabled(node => {
      if (node.getAttribute('content-desc') !== saveLocationLabel) return false;
      const [left, top, right, bottom] = node.getAttribute('bounds')?.match(/-?\d+/g)?.map(Number) ?? [];
      return left <= x && x < right && top <= y && y < bottom;
    }, true);
    // Espresso waits for app idleness after tapping, but the permission dialog needs a response first.
    stage('save-location', 'tap');
    tapScreenCenter(frame);
    const instrument = ['-s', device.id, 'shell', 'am', 'instrument', '-w'];
    const helper = `${process.env.FIELDOPS_LOCATION_FIXTURE_PACKAGE}/.LocationFixture`;
    stage('allow-foreground-location', 'toBe');
    allowForegroundLocation(instrument, helper, diagnostics.location);
    try {
      stage('fused-location-fix', 'toBe');
      const fix = execFileSync('adb', [...instrument,
        '-e', 'latitude', String(emulatorPosition.latitude), '-e', 'longitude', String(emulatorPosition.longitude),
        helper], { encoding: 'utf8' });
      diagnostics.location.fusedMockResult = /^INSTRUMENTATION_RESULT: fieldops_location=(fixture|input|mock-mode|mock-location)\r?$/m
        .exec(fix)?.[1] ?? 'unavailable';
      expect(diagnostics.location.fusedMockResult).toBe('fixture');
      diagnostics.location.afterFix = locationProviders();
      stage('location-confirmation', 'toBeVisible');
      await visible(by.text('Location saved'));
    } finally {
      diagnostics.location.afterAppRequest = locationProviders();
      const cleanup = spawnSync('adb', [...instrument, '-e', 'mode', 'clear', helper], { encoding: 'utf8' });
      diagnostics.location.fusedMockCleared = cleanup.status === 0
        && /^INSTRUMENTATION_RESULT: fieldops_location=cleared\r?$/m.test(cleanup.stdout);
    }
    stage('location-readback', 'toBe');
    expect((await writes(organizationId, allowed)).route_location).toBe(baseline.route_location + 1);
    stage('location-write-request', 'toEqual');
    expect(readRpcs().rpcs.filter(rpc => rpc.name === 'record_location_ping_v1').map(rpc => rpc.status)).toEqual([200]);
    stage('location-mock-cleanup', 'toBe');
    expect(diagnostics.location.fusedMockCleared).toBe(true);
  });

  async function openParcelScanner(stage) {
    await signIn(allowed, stage);
    stage('scan-baseline');
    const baseline = await writes(organizationId, allowed);
    stage('route-control', 'toBeVisible');
    await visible(route);
    stage('open-route', 'tap');
    await element(route).tap();
    const stop = by.label(`Stop 1, ${allowed.trackingNumber}`);
    stage('assigned-stop-control', 'toBeVisible');
    await visible(stop);
    stage('assigned-stop', 'tap');
    await element(stop).tap();
    const scan = by.id('mobile-v2-stop-scan-parcel').and(by.label('Scan parcel'));
    await scrollTo(scan, stage, 'scan-control', 'mobile-v2-stop-scan-parcel');
    stage('open-scan-sheet', 'tap', 'mobile-v2-stop-scan-parcel');
    await element(scan).tap();
    return baseline;
  }

  fixtureCase('parcel-scan', 'persists a manual parcel scan with enforcement off', async stage => {
    const baseline = await openParcelScanner(stage);
    const { barcode } = allowed.parcels[0];
    stage('manual-code-control', 'toBeVisible');
    await visible(by.label('Type code'));
    stage('open-manual-code', 'tap');
    await element(by.label('Type code')).tap();
    stage('enter-manual-code', 'replaceText', 'mobile-v2-stop-scan-manual-code');
    await element(by.id('mobile-v2-stop-scan-manual-code')).replaceText(barcode);
    const reasonId = `mobile-v2-stop-scan-reason-${reason}`;
    stage('choose-scan-reason', 'tap', reasonId);
    await element(by.id(reasonId)).tap();
    stage('submit-scan', 'tap', 'mobile-v2-stop-scan-manual-submit');
    await element(by.id('mobile-v2-stop-scan-manual-submit')).tap();
    stage('scan-confirmation', 'toBeVisible', 'mobile-v2-stop-scan-status');
    await visible(by.id('mobile-v2-stop-scan-status').and(by.text(`Parcel ${barcode} is confirmed at this stop.`)));
    stage('scan-readback', 'toBe');
    expect((await writes(organizationId, allowed)).parcel_scan).toBe(baseline.parcel_scan + 1);
  });

  fixtureCase('scanner-wedge', 'records one stop parcel from the keyboard wedge with enforcement off', async stage => {
    const baseline = await openParcelScanner(stage);
    const { barcode } = allowed.parcels[1];
    const inputId = 'mobile-v2-stop-scan-scanner-input';
    const input = element(by.id(inputId));
    stage('scanner-focus', 'toBeFocused', inputId);
    await waitFor(input).toBeFocused().withTimeout(15_000);
    stage('scanner-input', 'replaceText', inputId);
    await input.replaceText(barcode);
    stage('scanner-submit', 'tapReturnKey', inputId);
    await input.tapReturnKey();
    stage('scanner-confirmation', 'toBeVisible', 'mobile-v2-stop-scan-status');
    await visible(by.id('mobile-v2-stop-scan-status').and(by.text(`Parcel ${barcode} is confirmed at this stop.`)));
    stage('scanner-readback', 'toBe');
    const after = await writes(organizationId, allowed);
    expect(after.scanner_scan).toBe(baseline.scanner_scan + 1);
    expect(after.scans).toBe(baseline.scans + 1);
    expect(after.parcel_scan).toBe(baseline.parcel_scan);
  });

  fixtureCase('theme-switch-back',
    'persists driver theme switch-back across relaunches and returns to sign-in on sign-out',
    async stage => {
      await withTenantDisplayPolicy(organizationId, async setDisplayPolicy => {
        stage('seed-permitted-display-policy');
        await setDisplayPolicy(permittedDisplayPolicy, 'FieldOps CI permitted theme switch-back');
        await signIn(allowed, stage);

        stage('open-more-initial', 'tap');
        await element(more).tap();
        await expectMoreThemeState('hivis', themeKeys, stage, 'initial-permitted');

        const darkOptionId = themeOptionId('dark');
        stage('select-dark-theme', 'tap', darkOptionId, 'dark');
        await element(by.id(darkOptionId)).tap();
        await expectMoreThemeState('dark', themeKeys, stage, 'selected-dark');
        await expectProofScreenTheme(allowed, 'dark', stage, 'dark');

        await relaunchPreservingAppData('dark', stage, 'relaunch-dark');
        stage('open-more-after-dark-relaunch', 'tap', undefined, 'dark');
        await element(more).tap();
        await expectMoreThemeState('dark', themeKeys, stage, 'persisted-dark');

        const hivisOptionId = themeOptionId('hivis');
        stage('select-hivis-theme', 'tap', hivisOptionId, 'hivis');
        await element(by.id(hivisOptionId)).tap();
        await expectMoreThemeState('hivis', themeKeys, stage, 'selected-hivis');

        await relaunchPreservingAppData('hivis', stage, 'relaunch-hivis');
        stage('open-more-after-hivis-relaunch', 'tap', undefined, 'hivis');
        await element(more).tap();
        await expectMoreThemeState('hivis', themeKeys, stage, 'persisted-hivis');

        const signOutId = 'mobile-v2-more-sign-out';
        await scrollTo(by.id(signOutId), stage, 'sign-out-control', signOutId);
        stage('tap-sign-out', 'tap', signOutId, 'hivis');
        await element(by.id(signOutId)).tap();
        stage('sign-out-confirm-dialog', 'toBeVisible', undefined, 'hivis');
        await visible(by.text('This will clear local cached data and queued actions on this device.'));
        const confirmSignOut = by.type('android.widget.Button').and(by.text(/^Sign out$/i));
        stage('confirm-sign-out', 'tap', undefined, 'hivis');
        await visible(confirmSignOut);
        await element(confirmSignOut).tap();
        stage('signed-out-sign-in-screen', 'toBeVisible', 'mobile-signin-screen');
        await visible(by.id('mobile-signin-screen'));
      });
    });

  fixtureCase('theme-policy-lock',
    'enforces forced light and forced dark tenant policy locks over disallowed saved preferences across preferences and proof',
    async stage => {
      await withTenantDisplayPolicy(organizationId, async setDisplayPolicy => {
        stage('seed-permitted-policy-before-lock');
        await setDisplayPolicy(permittedDisplayPolicy, 'FieldOps CI save disallowed preference before policy lock');
        await signIn(allowed, stage);

        stage('open-more-save-dark', 'tap');
        await element(more).tap();
        const darkOptionId = themeOptionId('dark');
        await scrollTo(by.id(darkOptionId), stage, 'save-dark-option', darkOptionId);
        stage('save-dark-preference', 'tap', darkOptionId, 'dark');
        await element(by.id(darkOptionId)).tap();
        await expectMoreThemeState('dark', themeKeys, stage, 'saved-dark');

        await relaunchPreservingAppData('light', stage, 'forced-light', () =>
          setDisplayPolicy(forcedLightDisplayPolicy, 'FieldOps CI forced light theme policy lock'));
        stage('open-more-forced-light', 'tap', undefined, 'light');
        await element(more).tap();
        await expectMoreThemeState('light', ['light'], stage, 'forced-light');
        // Save light while permitted by forced-light so forced-dark next overrides a different saved preference.
        stage('save-light-preference', 'tap', themeOptionId('light'), 'light');
        await element(by.id(themeOptionId('light'))).tap();
        await expectProofScreenTheme(allowed, 'light', stage, 'forced-light');

        await relaunchPreservingAppData('dark', stage, 'forced-dark', () =>
          setDisplayPolicy(forcedDarkDisplayPolicy, 'FieldOps CI forced dark theme policy lock'));
        stage('open-more-forced-dark', 'tap', undefined, 'dark');
        await element(more).tap();
        await expectMoreThemeState('dark', ['dark'], stage, 'forced-dark');
        await expectProofScreenTheme(allowed, 'dark', stage, 'forced-dark');
      });
    });

  it('renders singular and plural hub pickup release labels on Android', async () => {
    const fixture = JSON.parse(readFileSync(join(fixtureDirectory(), 'fieldops-fixture.json'), 'utf8'));
    const one = await seedHubPickup(fixture);
    const three = await seedHubPickup(fixture, 3);
    const menu = tab('Open menu');
    const queue = by.id('mobile-v2-hub-pickup-queue');
    // The steps list repeats the button's words, so look inside the button.
    const releaseText = text => by.text(text).withAncestor(tab(text));
    await nativeCase('fixture', 'hub-pickup-release-labels', async stage => {
      await device.launchApp({ newInstance: true, delete: true });
      await signIn(one, stage, menu);
      await element(menu).tap();
      // The menu is longer than the small test screen.
      const hub = tab('Hub Pickup');
      await scrollTo(hub, stage, 'open-hub-pickup', 'mobile-v2-menu-mobile-hub-pickup');
      await element(hub).tap();

      stage('single-parcel-release', 'toExist', 'mobile-v2-hub-pickup-queue');
      const first = tab('Select ' + one.customer);
      await waitFor(element(first)).toExist().withTimeout(15_000);
      await waitFor(element(first)).toBeVisible().whileElement(queue).scroll(120, 'right');
      waitForAndroidBoundsToSettle('mobile-v2-hub-pickup-' + one.queueId);
      await element(first).tap();
      await waitFor(element(releaseText('Release 1 parcel'))).toExist().withTimeout(15_000);

      stage('three-parcel-release', 'toExist', 'mobile-v2-hub-pickup-queue');
      const next = tab('Select ' + three.customer);
      await waitFor(element(next)).toBeVisible().whileElement(queue).scroll(120, 'right');
      waitForAndroidBoundsToSettle('mobile-v2-hub-pickup-' + three.queueId);
      await element(next).tap();
      await waitFor(element(releaseText('Release 3 parcels'))).toExist().withTimeout(15_000);
    }, { driver: 'counter', drivers: [one, three] });
  });

  async function expectEnforcementRefusal(stage, withReadinessBlockers = false) {
    stage('refusal-baseline', 'toMatchObject');
    const before = await writes(organizationId, denied);
    expect(before).toMatchObject({ devices: 0, sessions: 0, locations: 0, scans: 0 });
    await signIn(denied, stage);
    stage('open-more', 'tap');
    await element(more).tap();
    if (withReadinessBlockers) {
      await scrollTo(by.text('Complete documents, vehicle, photos, cleaning, and pre-shift clearance before starting shift'),
        stage, 'pre-shift-readiness-blockers');
    }
    const refusalId = 'mobile-v2-more-device-registration-refusal';
    const refusal = by.id(refusalId).and(by.text('This device could not be registered. Contact your dispatcher.'));
    await scrollTo(refusal, stage, 'attestation-refusal-message', refusalId);
    if (withReadinessBlockers) {
      await scrollTo(startShift, stage, 'blocked-start-shift-control', 'mobile-v2-start-driver-shift');
      stage('start-shift-disabled', 'toBe', 'mobile-v2-start-driver-shift');
      expectAndroidControlEnabled(isStartShiftNode, false);
      stage('attempt-blocked-start-shift', 'tap', startShiftId);
      tapScreenCenter((await element(startShift).getAttributes()).frame);
    }
    stage('refusal-readback', 'toEqual');
    expect(await writes(organizationId, denied)).toEqual(before);
  }

  // Run the blocked case before completing the enforcement driver's onboarding.
  fixtureCase('enforcement-refusal-with-readiness-blockers',
    'shows the enforced device refusal alongside the pre-shift readiness blockers',
    stage => expectEnforcementRefusal(stage, true), 'b');

  fixtureCase('enforcement-refusal', 'refuses emulator device registration under enforcement and persists no writes', async stage => {
    stage('complete-enforcement-driver-onboarding');
    execFileSync(process.execPath, ['scripts/ci-hosted/fieldops-fixture.cjs', 'onboard', 'b']);
    await expectEnforcementRefusal(stage);
  }, 'b');
});
