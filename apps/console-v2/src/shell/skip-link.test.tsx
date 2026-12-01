// skip-link.test.tsx: Console V2 has one skip link per page, in the page language (#1311).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    Outlet: () => <div data-testid="shell-outlet" />,
    useLocation: () => ({ pathname: '/', search: '' }),
    useRouter: () => ({ navigate: vi.fn() }),
  };
});

import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import type { IdentityProviderMockValue } from '@/lib/identity';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { navigation as seedNavigation } from '@/lib/seed-raw/navigation.js';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { en } from '@/lib/seed-raw/i18n/en.js';
// @ts-expect-error - seed-raw/*.js has no declaration file by design
import { ar } from '@/lib/seed-raw/i18n/ar.js';
import { AppShell } from './AppShell';

const INDEX_HTML = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../index.html'),
  'utf8',
);
const IDENTITY: IdentityProviderMockValue = {
  capabilities: ['all'],
  user: {
    name: 'Test Operator',
    initials: 'TO',
    email: 'operator@example.test',
    access_scope_type: 'tenant',
    access_scope_id: null,
    organization_id: 'org_test',
  },
  scope: { tenant: { id: 'org_test', label: 'Test Logistics', rank: 2 } },
};

function skipLinks() {
  return [...document.querySelectorAll<HTMLAnchorElement>('a.skip-link, a[href="#main"]')];
}

describe('Console V2 skip link', () => {
  beforeEach(() => {
    vi.spyOn(api, 'getNavigation').mockReturnValue(seedNavigation as never);
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('index.html renders no skip link of its own', () => {
    const page = new DOMParser().parseFromString(INDEX_HTML, 'text/html');
    expect(page.querySelectorAll('a.skip-link, a[href="#main"]')).toHaveLength(0);
  });

  it.each([
    ['en', en.app.skip],
    ['ar', ar.app.skip],
  ] as const)('the signed-in shell has exactly one skip link in %s, to #main', (locale, text) => {
    // Mount into the real page body so a static link in index.html counts too.
    const page = new DOMParser().parseFromString(INDEX_HTML, 'text/html');
    document.body.innerHTML = page.body.innerHTML;
    const root = document.getElementById('root');
    expect(root).not.toBeNull();
    renderWithProviders(<AppShell />, { locale, identity: IDENTITY, container: root! });

    const links = skipLinks();
    expect(links).toHaveLength(1);
    expect(links[0].textContent?.trim()).toBe(text);
    expect(links[0].getAttribute('href')).toBe('#main');
    expect(document.getElementById('main')?.tagName).toBe('MAIN');
  });
});
