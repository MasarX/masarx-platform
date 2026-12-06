// App.tsx - top-level providers: QueryClient + Router + i18n + Theme + Identity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createRouter } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useState } from 'react';
import { routeTree } from './routeTree.gen';
import { I18nProvider, TenantTimeZoneSync } from './lib/i18n';
import { IdentityProvider } from '@/lib/identity';
import { ThemeProvider } from './lib/theme';
import { ToastRoot } from './shell/ToastRoot';
import { ErrorBoundary } from './components/ErrorBoundary';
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
  defaultPreload: 'intent',
  defaultPreloadStaleTime: 0,
  context: { queryClient },
  defaultNotFoundComponent: RouteNotFound,
  defaultErrorComponent: RouteError,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const LazyReactQueryDevtools = import.meta.env.DEV
  ? lazy(() =>
      import('@tanstack/react-query-devtools').then((mod) => ({
        default: mod.ReactQueryDevtools,
      })),
    )
  : null;

function DevQueryDevtools() {
  const [showDevtools, setShowDevtools] = useState(false);

  useEffect(() => {
    const toggle = () => setShowDevtools((v) => !v);
    window.toggleQueryDevtools = toggle;
    return () => {
      if (window.toggleQueryDevtools === toggle) {
        delete window.toggleQueryDevtools;
      }
    };
  }, []);

  if (!showDevtools || !LazyReactQueryDevtools) return null;

  return (
    <Suspense fallback={null}>
      <LazyReactQueryDevtools initialIsOpen={false} />
    </Suspense>
  );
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
        {import.meta.env.DEV ? <DevQueryDevtools /> : null}
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
