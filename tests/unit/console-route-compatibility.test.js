const fs = require('node:fs');
const path = require('node:path');
const repoRoot = path.resolve(__dirname, '../..');

describe('legacy Console compatibility routes', () => {
  const root = path.resolve(__dirname, '../..');

  test('keeps reporting aliases tenant-prefixed through the shared safe href contract', () => {
    const source = fs.readFileSync(
      path.join(root, 'apps/console/app/insights/reporting/page.tsx'),
      'utf8',
    );
    expect(source).toContain('withConsoleConfig');
    expect(source).toContain('resolveSafeHref(appBasePath, "/reporting")');
    expect(source).toContain('redirect(href)');

    const historicalSource = fs.readFileSync(
      path.join(root, 'apps/console/app/reporting/page.tsx'),
      'utf8',
    );
    expect(historicalSource).toContain('withConsoleConfig');
    expect(historicalSource).toContain('resolveSafeHref(appBasePath, "/#shipment-reporting")');
    expect(historicalSource).toContain('redirect(href)');
  });

  test('has an explicit page for the registry-declared workflow run steps resource', () => {
    const source = fs.readFileSync(
      path.join(root, 'apps/console/app/resources/workflow_run_steps/page.tsx'),
      'utf8',
    );
    expect(source).toContain('resourceKey="workflow_run_steps"');
    expect(source).toContain('withConsoleConfig');
  });

  test('guards Console pages against signed-out server execution and shares cached view context with RootLayout', () => {
    const appContextSource = fs.readFileSync(
      path.join(root, 'apps/console/app/app-context.ts'),
      'utf8',
    );
    const layoutSource = fs.readFileSync(
      path.join(root, 'apps/console/app/layout.tsx'),
      'utf8',
    );
    expect(appContextSource).toContain('createAppViewContext');
    expect(appContextSource).toContain('authMode: options?.authMode ?? "required"');
    expect(appContextSource).toContain('path.basename(process.cwd()) === "console"');
    expect(appContextSource).toContain('path.resolve(process.cwd(), "apps", "console")');
    expect(appContextSource).not.toContain('import.meta');
    expect(layoutSource).toContain('loadViewContext: getConsoleAppContext');
  });
});

test('keeps Console client boundaries free of the server UI barrel', () => {
  const inviteForm = fs.readFileSync(
    path.join(repoRoot, 'apps/console/app/resources/users/invite-form.tsx'),
    'utf8',
  );
  expect(inviteForm).toContain('from "@masarx/ui/client"');
  expect(inviteForm).not.toContain('from "@masarx/ui"');
  expect(inviteForm).not.toContain('server-only');
});

test('provides Console compatibility routes for every advertised platform destination', () => {
  for (const route of ['labels', 'subscription', 'organization-settings']) {
    const source = fs.readFileSync(
      path.join(repoRoot, `apps/console/app/platform/${route}/page.tsx`),
      'utf8',
    );
    expect(source).toContain('redirect(');
  }
});

test('serves shipment detail URLs through the server resource page', () => {
  const source = fs.readFileSync(
    path.join(repoRoot, 'apps/console/app/resources/shipments/[id]/page.tsx'),
    'utf8',
  );
  expect(source).toContain('params.id');
  expect(source).toContain('detail_open: "1"');
  expect(source).toContain('ShipmentResourcePage');
});
