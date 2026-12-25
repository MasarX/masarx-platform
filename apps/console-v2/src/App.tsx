// App.tsx - top-level providers: QueryClient + Router + i18n + Theme + Identity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createRouter } from '@tanstack/react-router';
import { routeTree } from './routeTree.gen';
import { consoleSearchOptions } from './lib/url-params';
import { I18nProvider, TenantTimeZoneSync } from './lib/i18n';
import { IdentityProvider } from '@/lib/identity';
import { ThemeProvider } from './lib/theme';
import { ToastRoot } from './shell/ToastRoot';
import { ErrorBoundary } from './components/ErrorBoundary';
import { QueryDevtools } from './components/QueryDevtools';
import { RouteError } from './shell/RouteError';
import { RouteNotFound } from './shell/RouteNotFound';

// One QueryClient for the whole app. Defaults match the AGENTS.md "row-driven" mandate:
// staleTime=30s so resolved settings/decision_log don't thrash; retry=1 so RLS denials surface fast.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
    mutations: {
      retry: 0,
    },
  },
});

const router = createRouter({
  routeTree,
  ...consoleSearchOptions,
  defaultPreload: 'intent',
  defaultPreloadStaleTime: 0,
  context: { queryClient },
  defaultNotFoundComponent: RouteNotFound,
  defaultErrorComponent: RouteError,
});

// The screen's code downloads while the language catalog and the session load. A failure here is
// silent: the router loads the same code again when it renders the route.
if (typeof window !== 'undefined') void router.preloadRoute({ to: window.location.pathname as never });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

export function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <I18nProvider>
            <IdentityProvider>
              <TenantTimeZoneSync />
              <RouterProvider router={router} />
              <ToastRoot />
            </IdentityProvider>
          </I18nProvider>
        </ThemeProvider>
        {import.meta.env.DEV ? <QueryDevtools /> : null}
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
