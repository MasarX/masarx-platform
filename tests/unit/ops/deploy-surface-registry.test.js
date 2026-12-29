const {
  loadDeploySurfaceRegistry,
  compileRegistry,
  resolveImpactSelectionForPaths,
  validateBrowserCaseTitles,
} = require('../../../scripts/ops/ci/deploy-surface-registry');

test('routes every root Markdown filename to the CI unit suite', () => {
  const { registry } = loadDeploySurfaceRegistry();
  const compiled = compileRegistry(registry);

  for (const file of ['GEMINI.md', 'DELIVERY.md', 'README.MD']) {
    const selection = resolveImpactSelectionForPaths(compiled, [file]);
    expect(selection.unmatchedFiles).toEqual([]);
    expect(selection.requiredSuites).toContain('test_unit');
  }
});

test('every registered browser case matches its project, spec and full title', () => {
  const { registry } = loadDeploySurfaceRegistry();
  expect(() => validateBrowserCaseTitles(registry)).not.toThrow();
});

test('reports unmatched titles across browser diagnostic profiles', () => {
  const { registry } = loadDeploySurfaceRegistry();
  const profiles = registry.ci.remote_fanout.diagnostic_profiles;
  const consoleCase = {
    project: 'console',
    file: 'tests/e2e/console-ui-stability.spec.ts',
    full_title: 'super admin can open table panels without runtime errors',
  };
  const portalCase = {
    project: 'portal',
    file: 'tests/e2e/portal-signed-in-coverage.spec.ts',
    full_title: 'Portal sender sees the loaded shipment list (missing)',
  };
  profiles['console-title-regression'] = { browser_cases: [consoleCase] };
  profiles['portal-title-regression'] = { browser_cases: [portalCase] };

  expect(() => validateBrowserCaseTitles(registry)).toThrow([
    'No Playwright test matches these browser cases:',
    '  console-title-regression [console] ' + consoleCase.file + ' › ' + consoleCase.full_title,
    '  portal-title-regression [portal] ' + portalCase.file + ' › ' + portalCase.full_title,
  ].join('\n'));
});
