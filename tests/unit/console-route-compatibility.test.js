const fs = require('node:fs');
const path = require('node:path');

describe('legacy Console compatibility routes', () => {
  const root = path.resolve(__dirname, '../..');

  test('keeps the shared reporting menu route on the legacy reporting page', () => {
    const source = fs.readFileSync(
      path.join(root, 'apps/console/app/insights/reporting/page.tsx'),
      'utf8',
    );
    expect(source).toContain('redirect("/reporting")');
  });

  test('has an explicit page for the registry-declared workflow run steps resource', () => {
    const source = fs.readFileSync(
      path.join(root, 'apps/console/app/resources/workflow_run_steps/page.tsx'),
      'utf8',
    );
    expect(source).toContain('resourceKey="workflow_run_steps"');
    expect(source).toContain('withConsoleConfig');
  });
});
