import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { useInsightsSearch, useUpdateSearch } from '@/modules/insights/_hooks';
import { consoleSearchOptions, readUrlParam, useUrlSource } from './url-params';
import { normalizeConsoleHref } from './legacy-hash-navigation';
import { useConsoleNavigator } from './useConsoleNavigator';

function mountRouter(initial: string, href = '/') {
  window.history.replaceState(null, '', initial);
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const root = createRootRoute();
  const router = createRouter({
    ...consoleSearchOptions,
    history: createBrowserHistory(),
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/',
        component: function Start() {
          const navigate = useConsoleNavigator();
          return <button onClick={() => navigate(href)}>Open</button>;
        },
      }),
      createRoute({
        getParentRoute: () => root,
        path: '/support/cases',
        component: function Case() {
          const source = useUrlSource();
          return <output>{readUrlParam('new_case_rating', source)}</output>;
        },
      }),
      createRoute({
        getParentRoute: () => root,
        path: '/insights/traces',
        component: function Traces() {
          const { cor, q } = useInsightsSearch();
          const update = useUpdateSearch();
          return (
            <button onClick={() => update({ q: 'false' })}>
              {cor}/{q}
            </button>
          );
        },
      }),
    ]),
  });
  onTestFinished(() => router.history.destroy());
  render(<RouterProvider router={router} />);
  return router;
}

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it.each([
  ['/support/cases', ''],
  ['#/support/cases', '#main'],
])('preserves string values navigating to %s', async (path, hash) => {
  const values = {
    new_case_shipment: '001',
    new_case_tracking: 'شحنة + & = ? # % "2"',
    new_case_rating: '2',
    q: 'true',
    literal: '"2"',
    ref: '9007199254740993',
  };
  const router = mountRouter('/', `${path}?${new URLSearchParams(values)}${hash}`);
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
  await screen.findByRole('status');
  expect(window.location.hash).toBe(hash);
  expect(window.location.pathname).toBe('/support/cases');
  expect(router.state.location.search).toEqual(values);
  for (const [key, value] of Object.entries(values)) {
    expect(new URLSearchParams(window.location.search).get(key)).toBe(value);
    expect(readUrlParam(key)).toBe(value);
  }
  expect(screen.getByRole('status').textContent).toBe('2');
});

it('keeps typed Insights filters as strings through a search-only update', async () => {
  mountRouter('/insights/traces?cor=2&q=true&tag=001&tag=002');
  fireEvent.click(await screen.findByRole('button', { name: '2/true' }));
  await screen.findByRole('button', { name: '2/false' });
  await waitFor(() => expect(readUrlParam('q')).toBe('false'));
  expect(new URLSearchParams(window.location.search).getAll('tag')).toEqual(['001', '002']);
  expect(readUrlParam('cor')).toBe('2');
});

it('keeps the fragment and repeated keys when normalizing a link outside the router', () => {
  const href = '#/support/cases?tag=2&tag=001&tag=true#main';
  expect(normalizeConsoleHref(href)).toBe(href.slice(1));
  expect(readUrlParam('new_case_rating', { hash: '#/support/cases?new_case_rating=2' })).toBe('2');
});
