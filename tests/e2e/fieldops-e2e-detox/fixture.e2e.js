const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Client } = require('pg');
const { by, device, element, waitFor } = require('detox');
const { connection, fixtureDirectory, reason } = require('../../../scripts/ci-hosted/fieldops-fixture.cjs');

const visible = matcher => waitFor(element(matcher)).toBeVisible().withTimeout(15_000);
async function scrollTo(matcher) {
  await waitFor(element(matcher)).toExist().withTimeout(15_000);
  await waitFor(element(matcher)).toBeVisible()
    .whileElement(by.type('android.widget.ScrollView').withDescendant(matcher)).scroll(200, 'down');
}
const startShift = by.id('mobile-v2-start-driver-shift');

async function signIn(driver) {
  await device.launchApp({ newInstance: true, delete: true });
  const email = by.id('mobile-signin-email');
  await visible(email);
  await element(email).replaceText(driver.email);
  await element(by.id('mobile-signin-password')).replaceText(driver.password);
  await element(by.id('mobile-signin-submit')).tap();
  await visible(by.label('More'));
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
  let baseline;

  beforeAll(() => {
    const fixture = JSON.parse(readFileSync(join(fixtureDirectory(), 'fieldops-fixture.json'), 'utf8'));
    organizationId = fixture.organizationId;
    [allowed, denied] = fixture.drivers;
  });

  it('registers the Android device with enforcement off', async () => {
    baseline = await writes(organizationId, allowed);
    expect(baseline.devices).toBe(0);
    await signIn(allowed);
    await element(by.label('More')).tap();
    await scrollTo(by.text('Readiness: auth ok - device online'));
    expect((await writes(organizationId, allowed)).devices).toBe(1);
  });

  it('persists the driver shift with enforcement off', async () => {
    await scrollTo(startShift);
    await element(startShift).tap();
    await visible(by.text(/^Shift active since /));
    expect((await writes(organizationId, allowed)).active_shift).toBe(baseline.active_shift + 1);
  });

  it('persists the assigned route location with enforcement off', async () => {
    const app = process.env.NEXT_PUBLIC_ANDROID_PACKAGE_FIELDOPS;
    for (const permission of ['ACCESS_COARSE_LOCATION', 'ACCESS_FINE_LOCATION']) {
      execFileSync('adb', ['-s', device.id, 'shell', 'pm', 'grant', app, `android.permission.${permission}`]);
    }
    await device.setLocation(37.4193, -122.0808);
    await element(by.label('Route')).tap();
    await visible(by.label('Open route map'));
    await element(by.label('Open route map')).tap();
    const saveLocation = element(by.label('Save current location')).atIndex(0);
    await waitFor(saveLocation).toBeVisible().withTimeout(15_000);
    await saveLocation.tap();
    await visible(by.text('Location saved'));
    expect((await writes(organizationId, allowed)).route_location).toBe(baseline.route_location + 1);
  });

  it('persists a manual parcel scan with enforcement off', async () => {
    await device.launchApp({ newInstance: true });
    await visible(by.label('Route'));
    await element(by.label('Route')).tap();
    const stop = by.label(`Stop 1, ${allowed.trackingNumber}`);
    await visible(stop);
    await element(stop).tap();
    const { barcode } = allowed.parcels[0];
    const scan = by.id('mobile-v2-stop-scan-parcel').and(by.label('Scan parcel'));
    await scrollTo(scan);
    await element(scan).tap();
    await visible(by.label('Type code'));
    await element(by.label('Type code')).tap();
    await element(by.id('mobile-v2-stop-scan-manual-code')).replaceText(barcode);
    await element(by.id(`mobile-v2-stop-scan-reason-${reason}`)).tap();
    await element(by.id('mobile-v2-stop-scan-manual-submit')).tap();
    await visible(by.id('mobile-v2-stop-scan-status').and(by.text(`Parcel ${barcode} is confirmed at this stop.`)));
    expect((await writes(organizationId, allowed)).parcel_scan).toBe(baseline.parcel_scan + 1);
  });

  it('returns from Dark to System in V2 Display and signs out after relaunch', async () => {
    await signIn(allowed);
    const more = by.label('More');
    for (const theme of ['dark', 'system']) {
      await element(more).tap();
      const option = by.label(`Theme ${theme}`);
      await scrollTo(option);
      await element(option).tap();
      await device.launchApp({ newInstance: true });
      await visible(more);
    }

    await element(more).tap();
    const signOut = by.label('Sign out');
    await scrollTo(signOut);
    await element(signOut).tap();
    const confirm = by.type('android.widget.Button').and(by.text('Sign out'));
    await visible(confirm);
    await element(confirm).tap();
    await visible(by.id('mobile-signin-screen'));
  });

  it('refuses emulator device registration under enforcement and persists no writes', async () => {
    await device.terminateApp();
    execFileSync(process.execPath, ['scripts/ci-hosted/fieldops-fixture.cjs', 'attestation', 'enforce']);
    const before = await writes(organizationId, denied);
    expect(before).toMatchObject({ devices: 0, sessions: 0, locations: 0, scans: 0 });
    await signIn(denied);
    await element(by.label('More')).tap();
    await scrollTo(by.text('Readiness: Attestation requires a native device build.'));
    expect(await writes(organizationId, denied)).toEqual(before);
  });
});
