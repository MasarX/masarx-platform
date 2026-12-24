import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerMocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  pathname: '/platform/config',
  search: '',
}));

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    useLocation: () => ({ pathname: routerMocks.pathname, search: routerMocks.search }),
    useNavigate: () => routerMocks.navigate,
    useRouter: () => ({ navigate: routerMocks.navigate }),
  };
});

import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { navigation as seedNavigation } from '@/lib/seed-raw/navigation.js';
import enShell from '@/lib/seed-raw/i18n/areas/en/shell';
import arShell from '@/lib/seed-raw/i18n/areas/ar/shell';
import enConfig from '@/lib/seed-raw/i18n/areas/en/platform-config';
import arConfig from '@/lib/seed-raw/i18n/areas/ar/platform-config';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { ConfigModule } from '@/modules/platform/config';
import { Sidenav } from './Sidenav';
import { Statusbar } from './Statusbar';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(TEST_DIR, '..');

interface SampleRow extends Record<string, unknown> {
  id: string;
  awb: string;
}

const SAMPLE_COLUMNS: Array<DataTableColumn<SampleRow>> = [{ key: 'awb', label: 'AWB', mono: true }];
const SAMPLE_ROWS: SampleRow[] = [{ id: 'row_1', awb: 'AWB-001' }];

describe('Console V2 shared accessibility markup (#1765)', () => {
  beforeEach(() => {
    window.history.pushState(null, '', '/platform/config');
    vi.spyOn(api, 'getNavigation').mockReturnValue(seedNavigation as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['en', enShell.shell.sidenav.label, enShell.shell.status.label],
    ['ar', arShell.shell.sidenav.label, arShell.shell.status.label],
  ] as const)('uses valid ARIA landmarks in shell (%s)', (locale, navLabel, statusLabel) => {
    const navView = renderWithProviders(<Sidenav pinned onTogglePin={() => {}} />, { locale });
    const nav = document.getElementById('primary-nav');
    expect(nav).not.toBeNull();
    expect(nav?.tagName).toBe('NAV');
    expect(nav).toHaveAttribute('aria-label', navLabel);
    expect(screen.getByRole('navigation', { name: navLabel })).toBe(nav);
    navView.unmount();

    renderWithProviders(<Statusbar />, { locale });
    const footer = document.querySelector('footer.statusbar');
    expect(footer).not.toBeNull();
    expect(footer).not.toHaveAttribute('role', 'status');
    expect(footer).toHaveAttribute('aria-label', statusLabel);
    expect(screen.getByRole('contentinfo', { name: statusLabel })).toBe(footer);
  });

  it('guards shell sources against disallowed ARIA roles on aside and footer landmarks', () => {
    const shellFiles = readdirSync(TEST_DIR).filter(
      (name) => name.endsWith('.tsx') && !name.endsWith('.test.tsx'),
    );
    for (const file of shellFiles) {
      const source = readFileSync(resolve(TEST_DIR, file), 'utf8');
      expect(source, `${file} must not place role="navigation" on <aside>`).not.toMatch(
        /<aside\b[^>]*role=["']navigation["']/,
      );
      expect(source, `${file} must not place role="status" on <footer>`).not.toMatch(
        /<footer\b[^>]*role=["']status["']/,
      );
    }
  });

  it.each([
    ['en', enShell.shell.table.rowActions],
    ['ar', arShell.shell.table.rowActions],
  ] as const)('gives row-actions header screen-reader text (%s)', (locale, label) => {
    renderWithProviders(
      <DataTable<SampleRow>
        columns={SAMPLE_COLUMNS}
        rows={SAMPLE_ROWS}
        rowActions={[{ label: 'Inspect', onClick: () => {} }]}
      />,
      { locale },
    );

    const actionsHeader = document.querySelector('th.dt-th-actions');
    expect(actionsHeader).not.toBeNull();
    const srText = actionsHeader?.querySelector('.sr-only');
    expect(srText?.textContent?.trim()).toBe(label);
    expect(screen.getByRole('columnheader', { name: label })).toBe(actionsHeader);
  });

  it('defines .sr-only in base.css and eliminates empty table headers across sibling tables', () => {
    const baseCss = readFileSync(resolve(SRC_DIR, 'styles/base.css'), 'utf8');
    expect(baseCss).toMatch(/\.sr-only\s*\{/);
    expect(baseCss).toMatch(/clip:\s*rect\(0,\s*0,\s*0,\s*0\)/);
    expect(baseCss).not.toMatch(/\.sr-only\s*\{[^}]*(display:\s*none|visibility:\s*hidden)/);

    const tableSources = [
      'components/DataTable.tsx',
      'modules/operate/route-plans.tsx',
      'modules/operate/dispatch-stops-pane.tsx',
    ];
    for (const relPath of tableSources) {
      const source = readFileSync(resolve(SRC_DIR, relPath), 'utf8');
      expect(source, `${relPath} has self-closing <th>`).not.toMatch(/<th\b[^>]*\/>/);
      expect(source, `${relPath} has empty <th>{}</th>`).not.toMatch(/<th\b[^>]*>\{\s*\}<\/th>/);
    }
  });

  it.each([
    ['en', enConfig.platformConfig.configModule.resolvedValue],
    ['ar', arConfig.platformConfig.configModule.resolvedValue],
  ] as const)('keeps sequential headings on ConfigModule (%s)', async (locale, resolvedHeading) => {
    renderWithProviders(<ConfigModule />, { locale, capabilities: ['settings.read'] });
    const heading = await screen.findByRole('heading', { name: resolvedHeading });
    expect(heading.tagName).toBe('H3');

    const levels = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6')).map((node) =>
      Number(node.tagName.slice(1)),
    );
    expect(levels.length).toBeGreaterThanOrEqual(4);
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i += 1) {
      expect(levels[i]).toBeLessThanOrEqual(levels[i - 1]! + 1);
    }
  });

  it('does not skip heading levels to h4 in platform config or warehouse modules', () => {
    for (const relPath of ['modules/platform/config.tsx', 'modules/platform/warehouse.tsx']) {
      const source = readFileSync(resolve(SRC_DIR, relPath), 'utf8');
      expect(source, `${relPath} must not skip directly to <h4>`).not.toMatch(/<h4\b/);
    }
  });
});
