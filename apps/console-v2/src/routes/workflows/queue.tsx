import { createFileRoute, redirect } from '@tanstack/react-router';
import { LEGACY_CONSOLE_PAGE_REDIRECTS } from '@/lib/legacy-routes';
import { buildRouteHead } from '@/lib/route-meta';

export const Route = createFileRoute('/workflows/queue')({
  beforeLoad: () => {
    throw redirect({
      to: LEGACY_CONSOLE_PAGE_REDIRECTS['/workflows/queue'],
      search: true,
      hash: true,
      replace: true,
    });
  },
  head: () => buildRouteHead('/workflows/queue'),
});
