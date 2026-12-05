import { createFileRoute, notFound, redirect } from '@tanstack/react-router';
import { resolveLegacyConsoleLocation } from '@/lib/legacy-routes';

export const Route = createFileRoute('/console/resources/$resource')({
  beforeLoad: ({ location }) => {
    const target = resolveLegacyConsoleLocation(location.pathname, location.searchStr);
    if (!target) throw notFound();
    const hash = location.hash ? `#${location.hash}` : '';
    throw redirect({
      href: `${target.to}${target.search}${hash}`,
      replace: true,
    });
  },
});
