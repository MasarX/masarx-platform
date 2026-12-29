// ar-rtl-typography-and-bidi.test.tsx: Arabic words never take a monospace face, the status bar and
// home shortcut keep their reading order in RTL, and Arabic screens show no raw English copy (#2599).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return { ...actual, useRouter: () => ({ navigate: vi.fn() }) };
});

import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { ar } from '@/lib/seed-raw/i18n/ar';
import { en } from '@/lib/seed-raw/i18n/en';
import arDashboard from '@/lib/seed-raw/i18n/areas/ar/dashboard';
import arShell from '@/lib/seed-raw/i18n/areas/ar/shell';
import { PageHeader } from '@/components/PageHeader';
import { DashboardModule, formatCommandExecution } from '@/modules/dashboard';
import { AppGuard } from '@/shell/AppGuard';
import { Statusbar } from '@/shell/Statusbar';

const STYLES = resolve(dirname(fileURLToPath(import.meta.url)), '../../styles');
const css = (name: string) =>
  readFileSync(resolve(STYLES, name), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');

/** Declarations of every rule whose selector list names `selector` exactly. */
function rulesFor(source: string, selector: string): string[] {
  const bodies: string[] = [];
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]!.split(',').map((part) => part.trim());
    if (selectors.includes(selector)) bodies.push(match[2]!);
  }
  return bodies;
}

const AR_TENANT = {
  capabilities: ['all'],
  user: {
    name: 'Test Operator',
    initials: 'TO',
    access_scope_type: 'tenant' as const,
    access_scope_id: null,
  },
  scope: { tenant: { id: 'org_test', label: 'Test Logistics', rank: 2 as const } },
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('console-v2.locale');
});

describe('Arabic typography in rtl.css', () => {
  const rtl = css('rtl.css');
  const tokens = css('tokens.css');

  it('gives the RTL label stack an Arabic sans for Arabic glyphs and no monospace fallback', () => {
    const [stack] = rulesFor(rtl, '[dir="rtl"]')
      .map((body) => /--font-mono:\s*([^;]+);/.exec(body)?.[1])
      .filter(Boolean);
    expect(stack).toBeDefined();
    const families = stack!.split(',').map((family) => family.trim());
    expect(families[0]).toBe("'Geist Mono'");
    expect(families[1]).toBe("'IBM Plex Sans Arabic'");
    expect(stack).not.toMatch(/monospace|ui-monospace|Menlo|SFMono/);
  });

  it('keeps the full monospace stack only on Latin code tokens', () => {
    expect(tokens).toMatch(/--font-code:\s*'Geist Mono',[^;]*monospace;/);
    expect(tokens).toMatch(/--font-mono:\s*var\(--font-code\);/);
    for (const token of ['.cell-id', '.run-row__id', '.kanban__card-id', '.ladder__id', '.kbd']) {
      expect(rulesFor(rtl, `[dir="rtl"] ${token}`).join(';'), token).toMatch(
        /font-family:\s*var\(--font-code\)/,
      );
    }
  });

  it.each([
    '.topbar__brand',
    '.brand-name',
    '.brand-app',
    '.brand-role',
    '.dt__table thead th',
    '.chip',
    '.cap-lock',
    '.scope-pill',
    '.section-eyebrow',
    '.statusbar',
    '.kpi__label',
    '.dash-grid .kpi__label',
    '.figure-strip .kpi__label',
    '.external-intake-toolbar__group-label',
    '.wf-node__kind',
    '.wf-topbar__eyebrow',
    '.wf-insp__step-kind',
    '.wf-insp__section-eyebrow',
  ])(
    'clears letter tracking and case transforms on %s',
    (selector) => {
      const body = rulesFor(rtl, `[dir="rtl"] ${selector}`).join(';');
      expect(body).toMatch(/letter-spacing:\s*0;/);
      expect(body).toMatch(/text-transform:\s*none;/);
    },
  );

  it('uses higher-specificity html[dir="rtl"] .kpi__label so lazy module CSS cannot re-add tracking', () => {
    const body = rulesFor(rtl, 'html[dir="rtl"] .kpi__label').join(';');
    expect(body).toMatch(/letter-spacing:\s*0;/);
    expect(body).toMatch(/text-transform:\s*none;/);
  });

  it('sets dashboard widget headers and tracking rail titles in the Arabic sans', () => {
    for (const selector of ['.eyebrow', '.pane__title', '.status-seg__label']) {
      expect(rulesFor(rtl, `[dir="rtl"] ${selector}`).join(';'), selector).toMatch(
        /font-family:\s*'IBM Plex Sans Arabic', var\(--font-ui\)/,
      );
    }
  });

  it.each(['.chip', '.cap-lock', '.scope-pill'])('leaves room for Arabic descenders in %s', (selector) => {
    const lineHeight = /line-height:\s*([\d.]+);/.exec(
      rulesFor(rtl, `[dir="rtl"] ${selector}`).join(';'),
    )?.[1];
    expect(Number(lineHeight)).toBeGreaterThanOrEqual(1.6);
  });
});

describe('Arabic status bar reading order', () => {
  it('isolates each exception count with its own label and the shortcut keys', () => {
    renderWithProviders(<Statusbar />, { locale: 'ar', identity: AR_TENANT });
    const exceptions = screen.getByTestId('statusbar-exceptions');
    const pairs = [...exceptions.querySelectorAll('bdi')].map((element) => element.textContent);
    expect(pairs).toHaveLength(2);
    expect(pairs[0]).toMatch(/^\d+ تعذّر تسليم$/);
    expect(pairs[1]).toMatch(/^\d+ معرّضة للخطر$/);

    const shortcut = within(screen.getByTestId('statusbar-shortcuts')).getByText('⌘K');
    expect(shortcut.tagName).toBe('BDI');
    expect(shortcut).toHaveAttribute('dir', 'ltr');
  });

  it('lets localized segments follow the page direction instead of forcing LTR', () => {
    renderWithProviders(<Statusbar />, { locale: 'ar', identity: AR_TENANT });
    const footer = document.querySelector('footer.statusbar')!;
    // `.mono` is forced to LTR in rtl.css, so only the Latin environment code may carry it.
    const mono = [...footer.querySelectorAll('.mono')];
    expect(mono.map((element) => element.textContent)).toEqual(['dev']);
    expect(mono[0]).toHaveAttribute('dir', 'ltr');
    expect(footer.querySelector('.status-evidence__text')?.textContent).toBe(arShell.shell.status.awaiting);
  });
});

describe('Arabic home and exceptions copy', () => {
  it('keeps the home palette shortcut in typing order', () => {
    renderWithProviders(<DashboardModule />, { locale: 'ar', capabilities: ['all'] });
    const button = screen.getByRole('button', {
      name: new RegExp(arDashboard.dashboard.toolbar.openPalette),
    });
    const shortcut = within(button).getByText('⌘K');
    expect(shortcut.tagName).toBe('BDI');
    expect(shortcut).toHaveAttribute('dir', 'ltr');
    expect(arDashboard.dashboard.toolbar.openPalette).not.toMatch(/⌘|K/);
  });

  it('titles the exceptions queue in Arabic without the English acronym', () => {
    renderWithProviders(<PageHeader moduleKey="exceptions" />, { locale: 'ar' });
    const title = screen.getByRole('heading', { level: 1 });
    expect(title).toHaveTextContent(/^الاستثناءات$/);
    expect(title.textContent).not.toMatch(/[A-Za-z]/);
  });

  it('localizes Dashboard print and navigate command execution labels in Arabic', () => {
    const arT = (path: string) => {
      if (path === 'dashboard.command.print') return arDashboard.dashboard.command.print;
      if (path === 'dashboard.command.navigate') return arDashboard.dashboard.command.navigate;
      return path;
    };
    expect(formatCommandExecution({ type: 'print' }, undefined, arT)).toBe('طباعة');
    expect(formatCommandExecution('print', undefined, arT)).toBe('طباعة');
    expect(formatCommandExecution({ type: 'navigate' }, undefined, arT)).toBe('فتح الصفحة');
  });
});

describe('console metadata error detail', () => {
  // postgrest-js rejects with a plain { message, code, details, hint } object, not an Error.
  const readFailure = { message: 'Synthetic read failure', code: 'P0001', details: null, hint: null };

  it.each([
    ['ar', ar],
    ['en', en],
  ] as const)('shows catalog copy, never the raw server message, in %s', async (locale, catalog) => {
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(true);
    vi.spyOn(api, 'isConsoleSeedModeEnabled').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockRejectedValue(readFailure);
    renderWithProviders(
      <AppGuard>
        <div />
      </AppGuard>,
      {
        locale,
        identity: {
          user: { access_scope_type: 'tenant', access_scope_id: null, status: 'active' },
          capabilities: ['routes.read'],
        },
      },
    );

    const region = await screen.findByTestId('app-guard-metadata-error');
    expect(
      within(region).getByRole('heading', { name: catalog.guard.metadataErrorTitle }),
    ).toBeInTheDocument();
    expect(within(region).getByText(catalog.guard.metadataErrorHint)).toBeInTheDocument();
    expect(region.textContent).not.toMatch(/Synthetic read failure/);
    expect(catalog.guard.metadataErrorHint).not.toBe(catalog.guard.metadataErrorTitle);
  });
});
