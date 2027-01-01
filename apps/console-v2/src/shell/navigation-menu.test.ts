// The menu the database ships, followed to the pages of this app. The list lives in the database test that keeps
// it equal to the stored menu, so a change to either side fails here or there.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as api from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { ROUTE_TITLES, type RoutePath } from '@/lib/route-meta';
// @ts-expect-error seed-raw is untyped JS
import { navigation as seedNavigation } from '@/lib/seed-raw/navigation.js';
import { canAccessNavItem, loadNavigation } from './navigation';

const root = resolve(__dirname, '../../../..');
const menuTest = readFileSync(
  resolve(root, 'supabase/tests/pgtap/0zz_console_menu_reachability_v1.sql'),
  'utf8',
);
const menu = [
  ...menuTest
    .slice(menuTest.indexOf('console menu: start'), menuTest.indexOf('console menu: end'))
    .matchAll(/^ {2}\('([^']+)', (?:'([^']+)'|NULL)/gm),
].map(([, route = '', capability]) => ({ route, capability: capability ?? null }));

/** Pages that only forward to another page. */
const FORWARDS = new Set<RoutePath>(['/network/hubs', '/workflows/queue', '/insights/telemetry']);

/** Pages without a check of their own, with the reason. */
const NO_SINGLE_CHECK: Partial<Record<RoutePath, string>> = {
  '/': 'open to everybody who signed in',
  '/platform/records': 'every list checks its own capability',
  '/platform/releases': 'everybody reads the published notes; publishing checks feature_flags.write',
};

const load = (items: unknown[]) => {
  const spy = vi
    .spyOn(api, 'getNavigation')
    .mockReturnValue({ app: 'console', groups: [{ id: 'all', label: 'All', items }] } as never);
  try {
    return loadNavigation().groups.flatMap((group) => group.items);
  } finally {
    spy.mockRestore();
  }
};
const pathOf = (routePath: string) => routePath.split(/[?#]/, 1)[0] as RoutePath;
const pages = Object.keys(ROUTE_TITLES) as RoutePath[];

function pageSource(route: RoutePath): string {
  const file = route === '/platform/records' ? '/platform/records/index' : route === '/' ? '/index' : route;
  const routeSource = readFileSync(resolve(__dirname, `../routes${file}.tsx`), 'utf8');
  // The health page is a set of tabs around the provider list, which holds the check.
  const page =
    route === '/integrations/health' ? 'integrations/health' : /@\/modules\/([^'"]+)/.exec(routeSource)?.[1];
  if (!page) return '';
  for (const suffix of ['.tsx', '/index.tsx', '.ts']) {
    try {
      return readFileSync(resolve(__dirname, `../modules/${page}${suffix}`), 'utf8');
    } catch {
      /* the next spelling */
    }
  }
  throw new Error(`No module for ${route}`);
}

const CHECKED_PAGES = pages.filter((page) => !NO_SINGLE_CHECK[page] && !FORWARDS.has(page));

describe('the stored Console menu', () => {
  let cachedItems: ReturnType<typeof load> | null = null;
  const storedItems = () =>
    (cachedItems ??= load(
      menu.map(({ route, capability }) => ({ key: route, label: route, icon: 'list', route, capability })),
    ));

  it('is read from the database test', () => {
    expect(menu.length).toBeGreaterThan(100);
  });

  it.each(menu.map((item) => [item.route]))('%s opens a page', (route) => {
    const [item] = load([{ key: route, label: route, icon: 'list', route }]);
    expect(pages).toContain(item && pathOf(item.routePath));
  });

  it('reaches every page', () => {
    const reached = new Set(storedItems().map((item) => pathOf(item.routePath)));
    expect(pages.filter((page) => !reached.has(page) && !FORWARDS.has(page))).toEqual([]);
  });

  it.each(CHECKED_PAGES)('%s capability is checked by the page', (route) => {
    const item = storedItems().find((entry) => pathOf(entry.routePath) === route);
    expect(item).toBeDefined();
    const constant = Object.entries(CAP).find(([, value]) => value === item?.capability)?.[0];
    expect(constant).toBeDefined();
    expect(pageSource(route)).toMatch(new RegExp(`CAP\\.${constant}\\b`));
  });
});

it('requires system.write even when a custom announcements item grants read access', () => {
  const [item] = load([{ route: '/platform/announcements', capability: 'settings.read' }]);
  expect(canAccessNavItem(item, { hasCapability: (cap) => cap === CAP.SETTINGS_READ })).toBe(false);
  expect(canAccessNavItem(item, { hasCapability: (cap) => cap === CAP.SYSTEM_WRITE })).toBe(true);
});

it('the demo menu reaches every page too', () => {
  const seed = seedNavigation as { groups: Array<{ items: unknown[] }> };
  const reached = new Set(
    load(seed.groups.flatMap((group) => group.items)).map((item) => pathOf(item.routePath)),
  );
  expect(pages.filter((page) => !reached.has(page) && !FORWARDS.has(page))).toEqual([]);
});
