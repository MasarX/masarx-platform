'use strict';

const { existsSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const MANIFEST_SCHEMA = 'masarx.signed-in-journey-route-manifest.v1';
const INDEX_MANIFEST_SCHEMA = 'masarx.signed-in-journey-manifest-index.v1';
const INDEX_MANIFEST_FILENAME = 'journey-routes-manifest.json';

const CAPTURE_LOCALES = Object.freeze(['en', 'ar']);
const CAPTURE_THEMES = Object.freeze(['light', 'dark']);
const CAPTURE_VIEWPORTS = Object.freeze({
  desktop: Object.freeze({ width: 1440, height: 900 }),
  phone: Object.freeze({ width: 390, height: 844 }),
});
const REQUIRED_STATES = Object.freeze(['empty', 'error', 'denied']);
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SAFE_IMAGE_NAME_RE = /^[a-z0-9][a-z0-9._-]*\.png$/;
const ROUTE_MANIFEST_PREFIX = 'route-manifest-';

// Canonical Issue #2323 signed-in journey capture inventory:
// 7 Console V2 operate/access routes + 2 Next.js Console workflow routes.
// Each route covers EN & AR, light & dark, desktop (1440x900) & phone (390x844),
// across empty, error, and denied states. States with `source: 'signed-in'` are
// already captured by `signed-in.spec.cjs`; states with `source: 'route-states'`
// are captured by `signed-in-route-states.spec.cjs`.
const JOURNEY_CAPTURE_ROUTES = Object.freeze([
  {
    slug: 'console-v2-operate-dispatch',
    app: 'console-v2',
    route: '/operate/dispatch',
    readCapability: 'routes.read',
    states: {
      empty: {
        source: 'signed-in',
        captureState: 'dispatch',
        role: 'dispatcher',
        region: '.state--empty',
        phone: '[data-testid="dispatch-phone-panel-runs"]',
      },
      denied: {
        source: 'route-states',
        captureState: 'dispatch-denied',
        role: 'finance_viewer',
        fixtureMode: 'denied',
        region: '.state--denied',
      },
      error: {
        source: 'route-states',
        captureState: 'dispatch-error',
        role: 'dispatcher',
        fixtureMode: 'list-error',
        listResource: 'route_runs',
        region: '.state--error',
      },
    },
  },
  {
    slug: 'console-v2-operate-exceptions',
    app: 'console-v2',
    route: '/operate/exceptions',
    readCapability: 'shipments.read',
    states: {
      empty: {
        source: 'signed-in',
        captureState: 'exceptions',
        role: 'dispatcher',
        region: '.state--empty',
      },
      denied: {
        source: 'route-states',
        captureState: 'exceptions-denied',
        role: 'finance_viewer',
        fixtureMode: 'denied',
        region: '.state--denied',
      },
      error: {
        source: 'route-states',
        captureState: 'exceptions-error',
        role: 'dispatcher',
        fixtureMode: 'list-error',
        listResource: 'tasks',
        region: '.state--error',
      },
    },
  },
  {
    slug: 'console-v2-operate-pickups',
    app: 'console-v2',
    route: '/operate/pickups',
    readCapability: 'pickups.read',
    states: {
      empty: {
        source: 'route-states',
        captureState: 'pickups-empty',
        role: 'pickup_reader',
        fixtureMode: 'empty',
        region: '.state--empty',
      },
      denied: {
        source: 'signed-in',
        captureState: 'pickups',
        role: 'dispatcher',
        region: '.state--denied',
      },
      error: {
        source: 'route-states',
        captureState: 'pickups-error',
        role: 'pickup_reader',
        fixtureMode: 'metadata-error',
        region: '[data-testid="app-guard-metadata-error"]',
        rootScope: true,
      },
    },
  },
  {
    slug: 'console-v2-operate-tracking-map',
    app: 'console-v2',
    route: '/operate/tracking-map',
    readCapability: 'shipments.read',
    states: {
      empty: {
        source: 'signed-in',
        captureState: 'tracking',
        role: 'dispatcher',
        region: '.tracking-map-layout',
      },
      denied: {
        source: 'route-states',
        captureState: 'tracking-denied',
        role: 'finance_viewer',
        fixtureMode: 'denied',
        region: '.state--denied',
      },
      error: {
        source: 'route-states',
        captureState: 'tracking-error',
        role: 'dispatcher',
        fixtureMode: 'list-error',
        listResource: 'shipments',
        region: '.state--error',
      },
    },
  },
  {
    slug: 'console-v2-operate-amend-cancel',
    app: 'console-v2',
    route: '/operate/amend-cancel',
    readCapability: 'shipments.read',
    states: {
      empty: {
        source: 'signed-in',
        captureState: 'amend',
        role: 'dispatcher',
        region: '.state--empty',
      },
      denied: {
        source: 'signed-in',
        captureState: 'amend-denied',
        role: 'finance_viewer',
        region: '.state--denied',
      },
      error: {
        source: 'route-states',
        captureState: 'amend-error',
        role: 'dispatcher',
        fixtureMode: 'metadata-error',
        region: '[data-testid="app-guard-metadata-error"]',
        rootScope: true,
      },
    },
  },
  {
    slug: 'console-v2-operate-route-plans',
    app: 'console-v2',
    route: '/operate/route-plans',
    readCapability: 'route_plans.read',
    states: {
      empty: {
        source: 'signed-in',
        captureState: 'plans',
        role: 'dispatcher',
        region: '.state--empty',
      },
      denied: {
        source: 'signed-in',
        captureState: 'plans-denied',
        role: 'finance_viewer',
        region: '.state--denied',
      },
      error: {
        source: 'route-states',
        captureState: 'plans-error',
        role: 'dispatcher',
        fixtureMode: 'list-error',
        listResource: 'route_plans',
        region: '.state--error',
      },
    },
  },
  {
    slug: 'console-v2-platform-access',
    app: 'console-v2',
    route: '/platform/access',
    readCapability: 'access_policy.read',
    states: {
      empty: {
        source: 'route-states',
        captureState: 'access-empty',
        role: 'access_reader',
        fixtureMode: 'empty',
        scope: '[data-testid="access-matrix-pane"]',
        region: '.state--empty',
      },
      denied: {
        source: 'signed-in',
        captureState: 'access',
        role: 'dispatcher',
        region: '.state--denied',
      },
      error: {
        source: 'route-states',
        captureState: 'access-error',
        role: 'access_reader',
        fixtureMode: 'policy-error',
        scope: '[data-testid="access-matrix-pane"]',
        region: '.state--error',
      },
    },
  },
  {
    slug: 'console-workflows-queue',
    app: 'console',
    route: '/workflows/queue',
    readCapability: 'manual_review.read',
    states: {
      empty: {
        source: 'route-states',
        captureState: 'queue-empty',
        role: 'manual_review_reader',
        fixtureMode: 'empty',
        region: '[data-testid="console-manual-review-queue-ready"]',
        marker: '[role="status"][data-state="empty"]',
      },
      denied: {
        source: 'signed-in',
        captureState: 'queue',
        role: 'dispatcher',
        region: '[data-testid="console-manual-review-queue-blocked"]',
      },
      error: {
        source: 'route-states',
        captureState: 'queue-error',
        role: 'manual_review_reader',
        fixtureMode: 'list-error',
        listResource: 'manual_review_tasks',
        region: '[data-testid="console-manual-review-queue-error"]',
      },
    },
  },
  {
    slug: 'console-workflows-tasks',
    app: 'console',
    route: '/workflows/tasks',
    readCapability: 'manual_review.read',
    states: {
      empty: {
        source: 'route-states',
        captureState: 'tasks-empty',
        role: 'manual_review_reader',
        fixtureMode: 'empty',
        region: '[data-testid="console-manual-review-tasks-ready"]',
        marker: '[role="status"][data-state="empty"]',
      },
      denied: {
        source: 'signed-in',
        captureState: 'tasks',
        role: 'dispatcher',
        region: '[data-testid="console-manual-review-tasks-blocked"]',
      },
      error: {
        source: 'route-states',
        captureState: 'tasks-error',
        role: 'manual_review_reader',
        fixtureMode: 'list-error',
        listResource: 'manual_review_tasks',
        region: '[data-testid="console-manual-review-tasks-error"]',
      },
    },
  },
]);

function routeManifestFilename(slug) {
  return `${ROUTE_MANIFEST_PREFIX}${slug}.json`;
}

function isManifestFile(fileName) {
  return fileName === INDEX_MANIFEST_FILENAME || fileName.startsWith(ROUTE_MANIFEST_PREFIX);
}

function routeStateCaptures(app) {
  const entries = [];
  for (const routeDef of JOURNEY_CAPTURE_ROUTES) {
    if (app && routeDef.app !== app) continue;
    for (const canonicalState of REQUIRED_STATES) {
      const spec = routeDef.states[canonicalState];
      if (!spec || spec.source !== 'route-states') continue;
      entries.push({
        app: routeDef.app,
        slug: routeDef.slug,
        route: routeDef.route,
        canonicalState,
        state: spec.captureState,
        role: spec.role,
        fixtureMode: spec.fixtureMode,
        ...(spec.listResource && { listResource: spec.listResource }),
        region: spec.region,
        ...(spec.phone && { phone: spec.phone }),
        ...(spec.scope && { scope: spec.scope }),
        ...(spec.marker && { marker: spec.marker }),
        ...(spec.rootScope && { rootScope: true }),
      });
    }
  }
  return entries;
}

function viewportNameFor(viewport) {
  if (!viewport || typeof viewport !== 'object') return null;
  for (const [name, expected] of Object.entries(CAPTURE_VIEWPORTS)) {
    if (viewport.width === expected.width && viewport.height === expected.height) return name;
  }
  return null;
}

function assertCommitSha(commit) {
  if (typeof commit !== 'string' || !COMMIT_SHA_RE.test(commit)) {
    throw new Error('Journey capture manifest requires a 40-character hexadecimal commit SHA');
  }
}

function validateCaptureRecord(record, expectedCommit) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('Invalid capture record: expected an object');
  }
  const { image, app, route, state, role, locale, theme, viewport, commit } = record;
  if (typeof image !== 'string' || !SAFE_IMAGE_NAME_RE.test(image)) {
    throw new Error(`Invalid capture record image: ${String(image)}`);
  }
  if (app !== 'console' && app !== 'console-v2' && app !== 'portal') {
    throw new Error(`Invalid capture record app: ${String(app)}`);
  }
  if (typeof route !== 'string' || !route.startsWith('/') || route.includes('..') || route.includes('?')) {
    throw new Error(`Invalid capture record route: ${String(route)}`);
  }
  if (typeof state !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(state)) {
    throw new Error(`Invalid capture record state: ${String(state)}`);
  }
  if (typeof role !== 'string' || !/^[a-z0-9_]+$/.test(role)) {
    throw new Error(`Invalid capture record role: ${String(role)}`);
  }
  if (!CAPTURE_LOCALES.includes(locale)) {
    throw new Error(`Invalid capture record locale: ${String(locale)}`);
  }
  if (!CAPTURE_THEMES.includes(theme)) {
    throw new Error(`Invalid capture record theme: ${String(theme)}`);
  }
  const viewportName = viewportNameFor(viewport);
  if (!viewportName) {
    throw new Error(`Invalid capture record viewport: ${JSON.stringify(viewport)}`);
  }
  assertCommitSha(commit);
  if (expectedCommit !== undefined && commit !== expectedCommit) {
    throw new Error(`Capture record commit mismatch for ${image}: expected ${expectedCommit}, got ${commit}`);
  }
  return {
    image,
    app,
    route,
    state,
    role,
    locale,
    theme,
    viewportName,
    viewport: { width: viewport.width, height: viewport.height },
    commit,
  };
}

function expectedRouteVariants(routeDef) {
  const variants = [];
  for (const canonicalState of REQUIRED_STATES) {
    const stateSpec = routeDef.states[canonicalState];
    for (const locale of CAPTURE_LOCALES) {
      for (const theme of CAPTURE_THEMES) {
        for (const [viewportName, viewport] of Object.entries(CAPTURE_VIEWPORTS)) {
          variants.push({
            canonicalState,
            captureState: stateSpec.captureState,
            role: stateSpec.role,
            locale,
            theme,
            viewportName,
            viewport: { width: viewport.width, height: viewport.height },
          });
        }
      }
    }
  }
  return variants;
}

function variantKey(canonicalState, locale, theme, viewportName) {
  return `${canonicalState}:${locale}:${theme}:${viewportName}`;
}

function buildRouteManifest(routeDef, records, commit, options = {}) {
  assertCommitSha(commit);
  const { existingImages = null } = options;
  const captureStateToCanonical = new Map(
    REQUIRED_STATES.map((canonical) => [routeDef.states[canonical].captureState, canonical]),
  );

  const byVariant = new Map();
  for (const raw of records) {
    if (!raw || raw.app !== routeDef.app || raw.route !== routeDef.route) continue;
    const valid = validateCaptureRecord(raw, commit);
    const canonicalState = captureStateToCanonical.get(valid.state);
    if (!canonicalState) continue;
    const stateSpec = routeDef.states[canonicalState];
    if (valid.role !== stateSpec.role) {
      throw new Error(
        `Capture record role mismatch for ${routeDef.slug} (${canonicalState}): expected ${stateSpec.role}, got ${valid.role}`,
      );
    }
    if (existingImages && !existingImages.has(valid.image)) {
      throw new Error(`Missing screenshot file referenced by capture record: ${valid.image}`);
    }
    const key = variantKey(canonicalState, valid.locale, valid.theme, valid.viewportName);
    if (byVariant.has(key)) {
      throw new Error(`Duplicate capture for ${routeDef.slug} variant ${key}`);
    }
    byVariant.set(key, {
      image: valid.image,
      canonicalState,
      captureState: valid.state,
      role: valid.role,
      locale: valid.locale,
      theme: valid.theme,
      viewportName: valid.viewportName,
      viewport: valid.viewport,
      commit: valid.commit,
    });
  }

  const expected = expectedRouteVariants(routeDef);
  const captures = [];
  const missingVariants = [];
  const byState = Object.fromEntries(REQUIRED_STATES.map((state) => [state, 0]));

  for (const variant of expected) {
    const key = variantKey(variant.canonicalState, variant.locale, variant.theme, variant.viewportName);
    const matched = byVariant.get(key);
    if (matched) {
      captures.push(matched);
      byState[variant.canonicalState] += 1;
    } else {
      missingVariants.push({
        canonicalState: variant.canonicalState,
        captureState: variant.captureState,
        role: variant.role,
        locale: variant.locale,
        theme: variant.theme,
        viewportName: variant.viewportName,
      });
    }
  }

  return {
    schema: MANIFEST_SCHEMA,
    commit,
    app: routeDef.app,
    route: routeDef.route,
    slug: routeDef.slug,
    readCapability: routeDef.readCapability,
    matrix: {
      locales: [...CAPTURE_LOCALES],
      themes: [...CAPTURE_THEMES],
      viewports: {
        desktop: { ...CAPTURE_VIEWPORTS.desktop },
        phone: { ...CAPTURE_VIEWPORTS.phone },
      },
      states: [...REQUIRED_STATES],
    },
    summary: {
      expected: expected.length,
      captured: captures.length,
      missing: missingVariants.length,
      complete: missingVariants.length === 0,
      byState,
    },
    missingVariants,
    captures,
  };
}

function validateRouteManifest(manifest, expectedCommit) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Invalid route manifest: expected an object');
  }
  if (manifest.schema !== MANIFEST_SCHEMA) {
    throw new Error(`Invalid route manifest schema: ${String(manifest.schema)}`);
  }
  assertCommitSha(manifest.commit);
  if (expectedCommit !== undefined && manifest.commit !== expectedCommit) {
    throw new Error(`Route manifest commit mismatch: expected ${expectedCommit}, got ${manifest.commit}`);
  }
  const routeDef = JOURNEY_CAPTURE_ROUTES.find(
    (entry) => entry.slug === manifest.slug && entry.app === manifest.app && entry.route === manifest.route,
  );
  if (!routeDef) {
    throw new Error(`Unknown route manifest target: ${String(manifest.slug)}`);
  }
  if (manifest.readCapability !== routeDef.readCapability) {
    throw new Error(`Route manifest readCapability mismatch for ${routeDef.slug}`);
  }
  if (!Array.isArray(manifest.captures) || !Array.isArray(manifest.missingVariants)) {
    throw new Error(`Route manifest captures/missingVariants must be arrays for ${routeDef.slug}`);
  }
  const expectedTotal = REQUIRED_STATES.length * CAPTURE_LOCALES.length * CAPTURE_THEMES.length
    * Object.keys(CAPTURE_VIEWPORTS).length;
  if (!manifest.summary ||
      manifest.summary.expected !== expectedTotal ||
      manifest.summary.captured !== manifest.captures.length ||
      manifest.summary.missing !== manifest.missingVariants.length ||
      manifest.summary.captured + manifest.summary.missing !== expectedTotal ||
      manifest.summary.complete !== (manifest.missingVariants.length === 0)) {
    throw new Error(`Route manifest summary inconsistent for ${routeDef.slug}`);
  }
  for (const capture of manifest.captures) {
    validateCaptureRecord({
      image: capture.image,
      app: manifest.app,
      route: manifest.route,
      state: capture.captureState,
      role: capture.role,
      locale: capture.locale,
      theme: capture.theme,
      viewport: capture.viewport,
      commit: capture.commit,
    }, manifest.commit);
    if (!REQUIRED_STATES.includes(capture.canonicalState)) {
      throw new Error(`Invalid canonicalState in route manifest: ${String(capture.canonicalState)}`);
    }
  }
  return manifest;
}

function buildJourneyManifestIndex(routeManifests, commit) {
  assertCommitSha(commit);
  const routes = routeManifests.map((manifest) => {
    validateRouteManifest(manifest, commit);
    return {
      slug: manifest.slug,
      app: manifest.app,
      route: manifest.route,
      readCapability: manifest.readCapability,
      manifest: routeManifestFilename(manifest.slug),
      summary: { ...manifest.summary, byState: { ...manifest.summary.byState } },
    };
  });
  const expected = routes.reduce((sum, item) => sum + item.summary.expected, 0);
  const captured = routes.reduce((sum, item) => sum + item.summary.captured, 0);
  const missing = routes.reduce((sum, item) => sum + item.summary.missing, 0);
  return {
    schema: INDEX_MANIFEST_SCHEMA,
    commit,
    routeCount: routes.length,
    summary: {
      expected,
      captured,
      missing,
      complete: missing === 0 && routes.length === JOURNEY_CAPTURE_ROUTES.length,
    },
    routes,
  };
}

function writeJourneyRouteManifests(outputDir, commit) {
  assertCommitSha(commit);
  if (!existsSync(outputDir)) {
    throw new Error(`Preview output directory does not exist: ${outputDir}`);
  }
  const files = readdirSync(outputDir);
  const existingImages = new Set(files.filter((name) => name.endsWith('.png')));
  const trackedTargets = new Set(JOURNEY_CAPTURE_ROUTES.map((entry) => `${entry.app}:${entry.route}`));
  const records = [];

  for (const name of files.sort()) {
    if (!name.endsWith('.json') || isManifestFile(name)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(outputDir, name), 'utf8'));
    } catch (error) {
      throw new Error(`Failed to parse capture record ${name}: ${error.message}`);
    }
    if (parsed && typeof parsed === 'object' && trackedTargets.has(`${parsed.app}:${parsed.route}`)) {
      records.push(parsed);
    }
  }

  const routeManifests = JOURNEY_CAPTURE_ROUTES.map((routeDef) => {
    const manifest = buildRouteManifest(routeDef, records, commit, { existingImages });
    validateRouteManifest(manifest, commit);
    writeFileSync(
      join(outputDir, routeManifestFilename(routeDef.slug)),
      JSON.stringify(manifest, null, 2) + '\n',
    );
    return manifest;
  });

  const index = buildJourneyManifestIndex(routeManifests, commit);
  writeFileSync(
    join(outputDir, INDEX_MANIFEST_FILENAME),
    JSON.stringify(index, null, 2) + '\n',
  );
  return { index, routeManifests };
}

module.exports = {
  CAPTURE_LOCALES,
  CAPTURE_THEMES,
  CAPTURE_VIEWPORTS,
  COMMIT_SHA_RE,
  INDEX_MANIFEST_FILENAME,
  INDEX_MANIFEST_SCHEMA,
  JOURNEY_CAPTURE_ROUTES,
  MANIFEST_SCHEMA,
  REQUIRED_STATES,
  buildJourneyManifestIndex,
  buildRouteManifest,
  expectedRouteVariants,
  isManifestFile,
  routeManifestFilename,
  routeStateCaptures,
  validateCaptureRecord,
  validateRouteManifest,
  writeJourneyRouteManifests,
};
