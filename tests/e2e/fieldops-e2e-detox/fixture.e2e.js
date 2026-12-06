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
async function scrollTo(matcher, stage, name, testId) {
  stage(name, 'toExist', testId);
  await waitFor(element(matcher)).toExist().withTimeout(15_000);
  stage(name, 'toBeVisible', testId);
  await waitFor(element(matcher)).toBeVisible()
    .whileElement(by.type('android.widget.ScrollView').withDescendant(matcher)).scroll(200, 'down');
}
const startShiftId = 'mobile-v2-start-driver-shift';
const startShift = by.id(startShiftId);
const isStartShiftNode = node => node.getAttribute('resource-id') === startShiftId;

function expectAndroidControlEnabled(matches, expected) {
  // React Native Pressable exposes disabled on the accessibility node. Detox reads View.isEnabled.
  const hierarchy = new DOMParser().parseFromString(readAndroidWindowHierarchy(), 'application/xml');
  const controls = Array.from(hierarchy.getElementsByTagName('node')).filter(matches);
  expect(controls.length).toBe(1);
  expect(controls[0].getAttribute('enabled')).toBe(String(expected));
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
            AND metadata->>'scan_input_mode' = 'manual_entry') AS parcel_scan`,
    [organizationId, driver.id, driver.routeRunId, driver.routeStopId, driver.parcels[0].barcode, reason]);
    return result;
  } finally {
    await db.end();
  }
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
    await visible(by.text('No active driver shift on this device.'));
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

  fixtureCase('parcel-scan', 'persists a manual parcel scan with enforcement off', async stage => {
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
    const { barcode } = allowed.parcels[0];
    const scan = by.id('mobile-v2-stop-scan-parcel').and(by.label('Scan parcel'));
    await scrollTo(scan, stage, 'scan-control', 'mobile-v2-stop-scan-parcel');
    stage('open-scan-sheet', 'tap', 'mobile-v2-stop-scan-parcel');
    await element(scan).tap();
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

  it('renders singular and plural hub pickup release labels on Android', async () => {
    const fixture = JSON.parse(readFileSync(join(fixtureDirectory(), 'fieldops-fixture.json'), 'utf8'));
    const one = await seedHubPickup(fixture);
    const three = await seedHubPickup(fixture, 3);
    const menu = tab('Open menu');
    const queue = by.id('mobile-v2-hub-pickup-queue');
    await nativeCase('fixture', 'hub-pickup-release-labels', async stage => {
      await device.launchApp({ newInstance: true, delete: true });
      await signIn(one, stage, menu);
      await element(menu).tap();
      const hub = tab('Hub Pickup');
      await visible(hub);
      await element(hub).tap();

      stage('single-parcel-release', 'toExist', 'mobile-v2-hub-pickup-queue');
      const first = tab('Select ' + one.customer);
      await visible(first);
      await element(first).tap();
      await waitFor(element(by.text('Release 1 parcel'))).toExist().withTimeout(15_000);

      stage('three-parcel-release', 'toExist', 'mobile-v2-hub-pickup-queue');
      const next = tab('Select ' + three.customer);
      await waitFor(element(next)).toBeVisible().whileElement(queue).scroll(120, 'right');
      await element(next).tap();
      await waitFor(element(by.text('Release 3 parcels'))).toExist().withTimeout(15_000);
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
      await scrollTo(by.text('Readiness: Complete documents, vehicle, photos, cleaning, and pre-shift clearance before starting shift'),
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
