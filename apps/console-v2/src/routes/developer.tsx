import { createFileRoute, Outlet, useRouterState } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { DeveloperHub } from '@/modules/developer/DeveloperHub';

export const Route = createFileRoute('/developer')({
  component: DeveloperRoute,
  head: () => buildRouteHead('/developer'),
});

function DeveloperRoute() {
  const leaf = useRouterState({ select: (state) => state.matches.at(-1)?.routeId });
  return leaf === Route.id ? <DeveloperHub /> : <Outlet />;
}
