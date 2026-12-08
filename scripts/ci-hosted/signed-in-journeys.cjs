'use strict';

const caseIds = new Map([
  ['console-signed-in-coverage.spec.ts', new Map([
    ['finance viewer can open the Console Dashboard', 'console-dashboard'],
  ])],
  ['console-pickup-batch2.spec.ts', new Map([
    ['dispatcher can open the route workspace and review pickup ledgers', 'console-dispatch-and-pickups'],
  ])],
  ['portal-signed-in-coverage.spec.ts', new Map([
    ['Portal sender sees the loaded shipment list (rows)', 'portal-shipments-rows'],
    ['Portal sender sees the loaded shipment list (other-rows)', 'portal-shipments-other-rows'],
    ['Portal sender sees the loaded shipment list (empty)', 'portal-shipments-empty'],
  ])],
]);
const specs = [...caseIds.keys()];
// Specs that need a hosted signed-in fixture (served build SHA and generated credentials), keyed by
// the preview-sweep mode that runs them. playwright.config.ts excludes each one from the default run,
// so this map is the only list of them (tests/unit/ops/hosted-signed-in-ownership.test.js).
const hostedSpecs = {
  SWEEP_CONSOLE_JOURNEYS: specs,
  SWEEP_PORTAL_JOURNEYS: ['portal-tracking-flow.spec.ts'],
};
const specGlobs = names => names.map(spec => '**/' + spec);
const defaultConfigIgnore = specGlobs(Object.values(hostedSpecs).flat());
const viewports = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };
const projects = Object.entries(viewports).flatMap(([size, viewport]) =>
  ['light', 'dark'].map(colorScheme => ({
    name: size + '-' + colorScheme, use: { viewport, colorScheme, hasTouch: size === 'phone' },
  })));

const variants = projects.map(project => project.name);
const failureCategories = [
  'FIXTURE_UNAVAILABLE',
  'SIGN_IN_FAILED/FORM_NOT_READY',
  'SIGN_IN_FAILED/NO_GRANT_REQUEST',
  'SIGN_IN_FAILED/GRANT_NO_RESPONSE',
  'SIGN_IN_FAILED/SHELL_NOT_READY',
  'SIGN_IN_FAILED/IDENTITY_MISMATCH',
  'SIGN_IN_FAILED/REQUEST_COUNT',
  'ROUTE_ASSERTION_FAILED/dashboard',
  'ROUTE_ASSERTION_FAILED/dispatch',
  'ROUTE_ASSERTION_FAILED/pickup-waves',
  'ROUTE_ASSERTION_FAILED/pickup-requests',
  'ROUTE_ASSERTION_FAILED/portal-shipments-rows',
  'ROUTE_ASSERTION_FAILED/portal-shipments-other-rows',
  'ROUTE_ASSERTION_FAILED/portal-shipments-empty',
  'EVIDENCE_FAILED/BAD_ARGUMENT',
  'EVIDENCE_FAILED/NOT_IN_VIEW',
  'EVIDENCE_FAILED/MASK_MISSING',
  'EVIDENCE_FAILED/MASK_NOT_VISIBLE',
  'EVIDENCE_FAILED/MASK_NOT_IN_VIEW',
  'EVIDENCE_FAILED/MASK_COVERED',
  'EVIDENCE_FAILED/THEME_MISMATCH',
  'EVIDENCE_FAILED/NAVIGATION_NOT_READY',
  'EVIDENCE_FAILED/CAPTURE_FAILED',
];

function describeCase({ spec, title, variant, outcome, error }) {
  let failureCategory = null;
  if (outcome === 'timedOut') {
    failureCategory = 'TIMEOUT';
  } else if (outcome === 'failed') {
    const serializedMessage = error?.message;
    // The Playwright worker prefixes a thrown Error's message with its name.
    const prefix = 'Error: ';
    const message = typeof serializedMessage === 'string' && serializedMessage.startsWith(prefix)
      ? serializedMessage.slice(prefix.length)
      : '';
    const knownCategory = failureCategories.find(category => category === message);
    if (knownCategory) {
      failureCategory = knownCategory;
    } else if (/^SIGN_IN_FAILED\/REJECTED_[1-5][0-9]{2}$/.test(message)) {
      failureCategory = 'SIGN_IN_FAILED/REJECTED';
    } else {
      failureCategory = 'UNKNOWN';
    }
  }

  return {
    caseId: caseIds.get(spec)?.get(title) ?? 'unknown-case',
    variant: variants.find(name => name === variant) ?? 'unknown-variant',
    outcome,
    failureCategory,
  };
}

module.exports = { specs, projects, testMatch: specGlobs(specs), hostedSpecs, specGlobs, defaultConfigIgnore, describeCase };
