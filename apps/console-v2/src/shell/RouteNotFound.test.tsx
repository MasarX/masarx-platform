import { QueryClient } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RouterContext } from '@/routes/__root';
import { Route as LegacyResourceRoute } from '@/routes/console/resources/$resource';
import { renderWithProviders } from '@/test/render';
import { AppShell } from './AppShell';
import { RouteNotFound } from './RouteNotFound';

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  '/resources/unknown-e2e-resource',
  '/console/resources/unknown-e2e-resource',
])('keeps the dashboard button available at %s until it is clicked', async (path) => {
  const user = userEvent.setup();
  const root = createRootRouteWithContext<RouterContext>()({ component: AppShell });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    context: { queryClient: new QueryClient() },
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/',
        component: () => <h1>Dashboard</h1>,
      }),
      createRoute({
        getParentRoute: () => root,
        path: '/console/resources/$resource',
        beforeLoad: LegacyResourceRoute.options.beforeLoad,
      }),
    ]),
    defaultNotFoundComponent: RouteNotFound,
  });

  renderWithProviders(<RouterProvider router={router} />, { locale: 'en' });
  const button = await screen.findByRole('button', { name: 'Back to dashboard' });
  expect(screen.getByText('Page not found')).toBeVisible();

  await act(() => router.invalidate());
  expect(router.state.location.pathname).toBe(path);
  expect(button).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Back to dashboard' })).toBe(button);

  await user.click(button);
  expect(await screen.findByRole('heading', { name: 'Dashboard' })).toBeVisible();
  expect(router.state.location.pathname).toBe('/');
});
