import { createFileRoute, redirect } from '@tanstack/react-router';
import { resolveLegacyConsoleLocation } from '@/lib/legacy-routes';

export const Route = createFileRoute('/console/resources/$resource')({
  beforeLoad: ({ location }) => {
    const target = resolveLegacyConsoleLocation(location.pathname, location.searchStr);
    const hash = location.hash ? `#${location.hash}` : '';
    throw redirect({
      href: target ? `${target.to}${target.search}${hash}` : '/',
      replace: true,
    });
  },
});
