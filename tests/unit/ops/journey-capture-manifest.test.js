'use strict';

const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { coreScreens } = require('../../../scripts/ci-hosted/preview-sweep-fixture.cjs');
const {
  CAPTURE_LOCALES,
  CAPTURE_THEMES,
  CAPTURE_VIEWPORTS,
  INDEX_MANIFEST_FILENAME,
  INDEX_MANIFEST_SCHEMA,
  JOURNEY_CAPTURE_ROUTES,
  MANIFEST_SCHEMA,
  REQUIRED_STATES,
  buildJourneyManifestIndex,
  buildRouteManifest,
  expectedRouteVariants,
  routeManifestFilename,
  routeStateCaptures,
  validateCaptureRecord,
  validateRouteManifest,
  writeJourneyRouteManifests,
} = require('../../preview-sweep/journey-capture-manifest.cjs');
const {
  SYNTHETIC_CAPTURE_ROLES,
  createJourneyRouteFixture,
} = require('../../preview-sweep/journey-route-fixture.cjs');

const root = resolve(__dirname, '../../..');
const sha = 'a'.repeat(40);
const foreignSha = 'b'.repeat(40);

function makeCaptureRecord(routeDef, variant, commit = sha) {
  const name = [
    routeDef.app,
    variant.locale,
    variant.theme,
    variant.viewportName,
    variant.captureState,
  ].join('-');
  return {
    image: `${name}.png`,
    app: routeDef.app,
    route: routeDef.route,
    state: variant.captureState,
    role: variant.role,
    locale: variant.locale,
    theme: variant.theme,
    viewport: variant.viewport,
    commit,
  };
}

describe('Issue #2323 signed-in journey capture route inventory', () => {
  test('covers all 7 Console V2 operate/access routes and both Next.js Console workflow routes', () => {
    expect(JOURNEY_CAPTURE_ROUTES.map(({ app, route }) => `${app}:${route}`)).toEqual([
      'console-v2:/operate/dispatch',
      'console-v2:/operate/exceptions',
      'console-v2:/operate/pickups',
      'console-v2:/operate/tracking-map',
      'console-v2:/operate/amend-cancel',
      'console-v2:/operate/route-plans',
      'console-v2:/platform/access',
      'console:/workflows/queue',
      'console:/workflows/tasks',
    ]);
    const slugs = JOURNEY_CAPTURE_ROUTES.map(({ slug }) => slug);
    expect(new Set(slugs).size).toBe(JOURNEY_CAPTURE_ROUTES.length);
  });

  test('defines empty, error, and denied coverage for every route across EN/AR, light/dark, 390/1440', () => {
    expect(CAPTURE_LOCALES).toEqual(['en', 'ar']);
    expect(CAPTURE_THEMES).toEqual(['light', 'dark']);
    expect(CAPTURE_VIEWPORTS).toEqual({
      desktop: { width: 1440, height: 900 },
      phone: { width: 390, height: 844 },
    });
    expect(REQUIRED_STATES).toEqual(['empty', 'error', 'denied']);

    for (const routeDef of JOURNEY_CAPTURE_ROUTES) {
      expect(Object.keys(routeDef.states).sort()).toEqual(['denied', 'empty', 'error']);
      expect(expectedRouteVariants(routeDef)).toHaveLength(24);
    }
  });

  test('aligns signed-in baseline states with preview-sweep-fixture coreScreens and avoids state name collisions', () => {
    const signedInSpec = readFileSync(resolve(root, 'tests/preview-sweep/signed-in.spec.cjs'), 'utf8');
    const literalStates = new Set([...signedInSpec.matchAll(/screenshot\(page, '([a-z]+)'/g)].map(([, s]) => s));
    const coreStatesByApp = {
      console: new Set(coreScreens.console.map(({ screen }) => screen)),
      'console-v2': new Set(coreScreens['console-v2'].map(({ screen }) => screen)),
    };
    const addedStatesByApp = { console: new Set(), 'console-v2': new Set() };

    for (const routeDef of JOURNEY_CAPTURE_ROUTES) {
      for (const canonical of REQUIRED_STATES) {
        const spec = routeDef.states[canonical];
        if (spec.source === 'signed-in') {
          const match = coreScreens[routeDef.app].find(
            (entry) => entry.screen === spec.captureState && entry.path === routeDef.route,
          );
          expect(match).toBeDefined();
          expect(match.role).toBe(spec.role);
          expect(match.region).toBe(spec.region);
          if (spec.phone) expect(match.phone).toBe(spec.phone);
        } else {
          expect(spec.source).toBe('route-states');
          expect(literalStates.has(spec.captureState)).toBe(false);
          expect(coreStatesByApp[routeDef.app].has(spec.captureState)).toBe(false);
          expect(addedStatesByApp[routeDef.app].has(spec.captureState)).toBe(false);
          addedStatesByApp[routeDef.app].add(spec.captureState);
        }
      }
    }

    expect(routeStateCaptures('console-v2').map(({ state }) => state)).toEqual([
      'dispatch-error',
      'dispatch-denied',
      'exceptions-error',
      'exceptions-denied',
      'pickups-empty',
      'pickups-error',
      'tracking-error',
      'tracking-denied',
      'amend-error',
      'plans-error',
      'access-empty',
      'access-error',
    ]);
    expect(routeStateCaptures('console').map(({ state }) => state)).toEqual([
      'queue-empty',
      'queue-error',
      'tasks-empty',
      'tasks-error',
    ]);
  });

  test('uses registered Console V2 capability keys for all Console V2 routes', () => {
    const capabilitiesSource = readFileSync(
      resolve(root, 'apps/console-v2/src/lib/capabilities.ts'),
      'utf8',
    );
    const registered = new Set(
      [...capabilitiesSource.matchAll(/:\s*'([a-z0-9_]+\.[a-z0-9_]+)'/g)].map(([, key]) => key),
    );
    for (const routeDef of JOURNEY_CAPTURE_ROUTES) {
      if (routeDef.app === 'console-v2') {
        expect(registered.has(routeDef.readCapability)).toBe(true);
      } else {
        expect(routeDef.readCapability).toBe('manual_review.read');
      }
    }
  });
});

describe('commit-stamped per-route manifest schema and validation', () => {
  const dispatchRoute = JOURNEY_CAPTURE_ROUTES.find((entry) => entry.route === '/operate/dispatch');

  test('validateCaptureRecord accepts valid records and fails closed on invalid fields or foreign commit', () => {
    const [variant] = expectedRouteVariants(dispatchRoute);
    const valid = makeCaptureRecord(dispatchRoute, variant);
    expect(validateCaptureRecord(valid, sha)).toMatchObject({
      image: valid.image,
      app: 'console-v2',
      route: '/operate/dispatch',
      viewportName: 'desktop',
      commit: sha,
    });

    const invalidCases = [
      { ...valid, commit: foreignSha },
      { ...valid, commit: 'not-a-sha' },
      { ...valid, image: '../escape.png' },
      { ...valid, image: 'capture.jpg' },
      { ...valid, app: 'unknown' },
      { ...valid, route: '/operate/dispatch?x=1' },
      { ...valid, locale: 'fr' },
      { ...valid, theme: 'hivis' },
      { ...valid, viewport: { width: 1280, height: 800 } },
      { ...valid, role: 'Bad-Role!' },
    ];
    for (const bad of invalidCases) {
      expect(() => validateCaptureRecord(bad, sha)).toThrow();
    }
  });

  test('buildRouteManifest produces a complete 24-variant commit-stamped manifest and tracks missing variants', () => {
    const variants = expectedRouteVariants(dispatchRoute);
    const records = variants.map((variant) => makeCaptureRecord(dispatchRoute, variant));
    const images = new Set(records.map(({ image }) => image));

    const complete = buildRouteManifest(dispatchRoute, records, sha, { existingImages: images });
    expect(validateRouteManifest(complete, sha)).toBe(complete);
    expect(complete).toMatchObject({
      schema: MANIFEST_SCHEMA,
      commit: sha,
      app: 'console-v2',
      route: '/operate/dispatch',
      slug: 'console-v2-operate-dispatch',
      readCapability: 'routes.read',
      summary: {
        expected: 24,
        captured: 24,
        missing: 0,
        complete: true,
        byState: { empty: 8, error: 8, denied: 8 },
      },
      missingVariants: [],
    });
    expect(complete.captures).toHaveLength(24);

    // Partial coverage reports exact missing variants without failing.
    const partial = buildRouteManifest(dispatchRoute, records.slice(0, 10), sha, { existingImages: images });
    expect(validateRouteManifest(partial, sha)).toBe(partial);
    expect(partial.summary).toMatchObject({
      expected: 24,
      captured: 10,
      missing: 14,
      complete: false,
    });
    expect(partial.missingVariants).toHaveLength(14);
  });

  test('buildRouteManifest rejects missing screenshots, duplicate variants, wrong role, and foreign commits', () => {
    const variants = expectedRouteVariants(dispatchRoute);
    const first = makeCaptureRecord(dispatchRoute, variants[0]);

    expect(() => buildRouteManifest(dispatchRoute, [first], sha, { existingImages: new Set() }))
      .toThrow('Missing screenshot file');
    expect(() => buildRouteManifest(dispatchRoute, [first, first], sha))
      .toThrow('Duplicate capture');
    expect(() => buildRouteManifest(dispatchRoute, [{ ...first, role: 'finance_viewer' }], sha))
      .toThrow('role mismatch');
    expect(() => buildRouteManifest(dispatchRoute, [{ ...first, commit: foreignSha }], sha))
      .toThrow('commit mismatch');
  });

  test('buildJourneyManifestIndex aggregates a complete 216-capture matrix across all 9 routes', () => {
    const manifests = JOURNEY_CAPTURE_ROUTES.map((routeDef) => {
      const records = expectedRouteVariants(routeDef).map((variant) => makeCaptureRecord(routeDef, variant));
      const images = new Set(records.map(({ image }) => image));
      return buildRouteManifest(routeDef, records, sha, { existingImages: images });
    });
    const index = buildJourneyManifestIndex(manifests, sha);
    expect(index).toMatchObject({
      schema: INDEX_MANIFEST_SCHEMA,
      commit: sha,
      routeCount: 9,
      summary: { expected: 216, captured: 216, missing: 0, complete: true },
    });
    expect(index.routes.map(({ manifest }) => manifest)).toEqual(
      JOURNEY_CAPTURE_ROUTES.map(({ slug }) => routeManifestFilename(slug)),
    );
  });

  test('writeJourneyRouteManifests writes all 9 per-route manifests and index manifest, ignoring untracked routes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'journey-manifest-'));
    try {
      // Write a complete 24-variant set for dispatch, 1 sample variant for queue, plus an untracked portal capture.
      const queueRoute = JOURNEY_CAPTURE_ROUTES.find((entry) => entry.route === '/workflows/queue');
      const seededRecords = [
        ...expectedRouteVariants(dispatchRoute).map((variant) => makeCaptureRecord(dispatchRoute, variant)),
        makeCaptureRecord(queueRoute, expectedRouteVariants(queueRoute)[0]),
      ];
      for (const record of seededRecords) {
        writeFileSync(join(dir, record.image), 'png-bytes');
        writeFileSync(join(dir, record.image.replace(/\.png$/, '.json')), JSON.stringify(record));
      }
      writeFileSync(join(dir, 'portal-en-light-desktop-create.png'), 'png-bytes');
      writeFileSync(join(dir, 'portal-en-light-desktop-create.json'), JSON.stringify({
        image: 'portal-en-light-desktop-create.png',
        app: 'portal',
        route: '/resources/shipments/new',
        state: 'create',
        role: 'sender_user',
        locale: 'en',
        theme: 'light',
        viewport: { width: 1440, height: 900 },
        commit: sha,
      }));

      const { index, routeManifests } = writeJourneyRouteManifests(dir, sha);
      expect(routeManifests).toHaveLength(9);
      expect(index).toMatchObject({
        schema: INDEX_MANIFEST_SCHEMA,
        commit: sha,
        routeCount: 9,
        summary: { expected: 216, captured: 25, missing: 191, complete: false },
      });

      const diskIndex = JSON.parse(readFileSync(join(dir, INDEX_MANIFEST_FILENAME), 'utf8'));
      expect(diskIndex).toEqual(index);

      const dispatchManifest = JSON.parse(readFileSync(join(dir, routeManifestFilename(dispatchRoute.slug)), 'utf8'));
      expect(validateRouteManifest(dispatchManifest, sha).summary).toMatchObject({
        expected: 24,
        captured: 24,
        missing: 0,
        complete: true,
      });
      const queueManifest = JSON.parse(readFileSync(join(dir, routeManifestFilename(queueRoute.slug)), 'utf8'));
      expect(validateRouteManifest(queueManifest, sha).summary).toMatchObject({
        expected: 24,
        captured: 1,
        missing: 23,
        complete: false,
      });

      // Calling writeJourneyRouteManifests again is idempotent (ignores existing manifest files).
      const second = writeJourneyRouteManifests(dir, sha);
      expect(second.index).toEqual(index);

      // Corrupting a tracked capture with a foreign commit fails closed.
      const firstVariant = expectedRouteVariants(dispatchRoute)[0];
      const badRecord = makeCaptureRecord(dispatchRoute, firstVariant, foreignSha);
      writeFileSync(join(dir, badRecord.image.replace(/\.png$/, '.json')), JSON.stringify(badRecord));
      expect(() => writeJourneyRouteManifests(dir, sha)).toThrow('commit mismatch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildJourneyManifestIndex fails closed when a route manifest fails validation', () => {
    const complete = buildRouteManifest(dispatchRoute, [], sha);
    expect(() => buildJourneyManifestIndex([{ ...complete, commit: foreignSha }], sha))
      .toThrow('commit mismatch');
  });
});

describe('journey route synthetic fixture capability and error contracts', () => {
  async function rpc(role, mode, name, body = {}, options = {}) {
    const fixture = createJourneyRouteFixture();
    const account = fixture.session(role, mode, undefined, options);
    const result = {};
    const payload = Buffer.from(JSON.stringify(body));
    await fixture.handle({
      method: 'POST',
      url: '/rest/v1/rpc/' + name,
      headers: { authorization: 'Bearer ' + account.session.access_token },
      async *[Symbol.asyncIterator]() { yield payload; },
    }, {
      writeHead(status) { result.status = status; },
      end(text) { result.body = JSON.parse(text); },
    });
    account.dispose();
    return result;
  }

  test('denies finance_viewer reads requiring routes.read and shipments.read', async () => {
    await expect(rpc('finance_viewer', 'denied', 'ui_list_resource_v1', { p_resource: 'route_runs' })).resolves.toEqual({
      status: 403,
      body: { code: '42501', message: 'Missing required capability: routes.read' },
    });
    await expect(rpc('finance_viewer', 'denied', 'ui_list_resource_v1', { p_resource: 'shipments' })).resolves.toEqual({
      status: 403,
      body: { code: '42501', message: 'Missing required capability: shipments.read' },
    });
  });

  test('grants pickup_reader empty pickup RPC reads and denies roles lacking pickups.read', async () => {
    expect(SYNTHETIC_CAPTURE_ROLES.pickup_reader.required).toContain('pickups.read');
    for (const name of ['pickup_requests_list_v1', 'pickup_waves_list_v1', 'pickup_failures_list_v1']) {
      await expect(rpc('pickup_reader', 'empty', name)).resolves.toEqual({ status: 200, body: [] });
      await expect(rpc('dispatcher', 'empty', name)).resolves.toEqual({
        status: 403,
        body: { code: '42501', message: 'Missing required capability: pickups.read' },
      });
    }
  });

  test('serves empty policy envelope and policy-error for access_reader and denies roles lacking access_policy.read', async () => {
    const ok = await rpc('access_reader', 'empty', 'resolve_access_control_policy_v2');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      ok: true,
      policy: { capabilities: [], roles: [], denies: [], resource_map: {} },
      scope_type: 'global',
      scope_id: null,
    });
    expect(typeof ok.body.settings_id).toBe('string');

    await expect(rpc('access_reader', 'policy-error', 'resolve_access_control_policy_v2')).resolves.toEqual({
      status: 400,
      body: { code: 'P0001', message: 'Synthetic access policy failure' },
    });
    await expect(rpc('dispatcher', 'empty', 'resolve_access_control_policy_v2')).resolves.toEqual({
      status: 403,
      body: { code: '42501', message: 'Missing required capability: access_policy.read' },
    });
  });

  test('serves empty and list-error manual review reads for manual_review_reader and denies dispatcher', async () => {
    await expect(rpc('manual_review_reader', 'empty', 'ui_list_resource_v1', { p_resource: 'manual_review_tasks' }))
      .resolves.toEqual({
        status: 200,
        body: { items: [], total: 0, total_strategy: 'exact', total_is_estimate: false },
      });
    await expect(rpc(
      'manual_review_reader',
      'list-error',
      'ui_list_resource_v1',
      { p_resource: 'manual_review_tasks' },
      { listErrorResource: 'manual_review_tasks' },
    ))
      .resolves.toEqual({
        status: 400,
        body: { code: 'P0001', message: 'Synthetic read failure' },
      });
    await expect(rpc('dispatcher', 'empty', 'ui_list_resource_v1', { p_resource: 'manual_review_tasks' }))
      .resolves.toEqual({
        status: 403,
        body: { code: '42501', message: 'Missing required capability: manual_review.read' },
      });
  });

  test('fails only the active screen listResource in list-error mode while keeping boot/shell lists healthy', async () => {
    const empty = { items: [], total: 0, total_strategy: 'exact', total_is_estimate: false };
    const fixture = createJourneyRouteFixture();
    expect(() => fixture.session('dispatcher', 'list-error')).toThrow('listErrorResource');

    await expect(rpc('dispatcher', 'list-error', 'ui_list_resource_v1', { p_resource: 'settings_category_registry' }, { listErrorResource: 'route_runs' }))
      .resolves.toEqual({ status: 200, body: empty });
    await expect(rpc('dispatcher', 'list-error', 'ui_list_resource_v1', { p_resource: 'ops_alerts' }, { listErrorResource: 'route_runs' }))
      .resolves.toEqual({ status: 200, body: empty });
    await expect(rpc('dispatcher', 'list-error', 'ui_list_resource_v1', { p_resource: 'tasks' }, { listErrorResource: 'route_runs' }))
      .resolves.toEqual({ status: 200, body: empty });
    await expect(rpc('dispatcher', 'list-error', 'ui_list_resource_v1', { p_resource: 'route_runs' }, { listErrorResource: 'route_runs' }))
      .resolves.toEqual({ status: 400, body: { code: 'P0001', message: 'Synthetic read failure' } });
    await expect(rpc('dispatcher', 'list-error', 'ui_list_resource_v1', { p_resource: 'tasks' }, { listErrorResource: 'tasks' }))
      .resolves.toEqual({ status: 400, body: { code: 'P0001', message: 'Synthetic read failure' } });
    await expect(rpc('dispatcher', 'list-error', 'ui_list_resource_v1', { p_resource: 'settings_category_registry' }, { listErrorResource: 'tasks' }))
      .resolves.toEqual({ status: 200, body: empty });

    const thresholds = await rpc('dispatcher', 'list-error', 'resolve_console_settings_v1', {
      p_category: 'route_plan_thresholds',
    }, { listErrorResource: 'route_plans' });
    expect(thresholds.status).toBe(200);
    expect(thresholds.body[0].value).toEqual({ fail_count_warn: 2 });

    await expect(rpc('dispatcher', 'metadata-error', 'ui_read_registry_v1')).resolves.toEqual({
      status: 400,
      body: { code: 'P0001', message: 'Synthetic read failure' },
    });
  });

  test('declares a screen listResource for every list-error route-state capture', () => {
    const listErrorCaptures = routeStateCaptures().filter(({ fixtureMode }) => fixtureMode === 'list-error');
    expect(listErrorCaptures.map(({ state, listResource }) => [state, listResource])).toEqual([
      ['dispatch-error', 'route_runs'],
      ['exceptions-error', 'tasks'],
      ['tracking-error', 'shipments'],
      ['plans-error', 'route_plans'],
      ['queue-error', 'manual_review_tasks'],
      ['tasks-error', 'manual_review_tasks'],
    ]);
  });
});

describe('preview-sweep route-states spec contract', () => {
  const specSource = readFileSync(resolve(root, 'tests/preview-sweep/signed-in-route-states.spec.cjs'), 'utf8');

  test('enforces commit binding, mask coverage, locale symmetry, failure logging, and manifest generation', () => {
    expect(specSource).toContain('COMMIT_SHA_RE.test(commit');
    expect(specSource).toContain('assertMasksUncovered(masks)');
    expect(specSource).toContain('[data-evidence-mask="context-identity"]');
    expect(specSource).toContain('writeJourneyRouteManifests(output, commit)');
    expect(specSource).toContain('listErrorResource: group.listResource');
    expect(specSource).toContain('SWEEP-FAIL');
    expect(specSource).toContain('SWEEP-ERROR ');
    // Title format keeps locale as the only varying token between en and ar (suite-coverage checkPreviewLegs).
    expect(specSource).toContain("test(['journey-states', app, locale, theme, size].join(' ')");
  });
});
