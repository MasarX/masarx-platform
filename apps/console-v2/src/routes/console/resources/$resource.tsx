import { createFileRoute, notFound, redirect } from '@tanstack/react-router';
import { getReadRegistry, objectRecord } from '@/lib/data-source';
import { resolveLegacyConsoleLocation } from '@/lib/legacy-routes';
import { recordsHref } from '@/lib/records-href';

export const Route = createFileRoute('/console/resources/$resource')({
  beforeLoad: ({ location, params }) => {
    const target = resolveLegacyConsoleLocation(location.pathname, location.searchStr);
    const hash = location.hash ? `#${location.hash}` : '';
    if (target) throw redirect({ href: `${target.to}${target.search}${hash}`, replace: true });

    // No screen of its own: the records list opens any resource the registry holds. Before the registry
    // has loaded, that list decides.
    const resource = params.resource.trim().toLowerCase();
    const registry = objectRecord(getReadRegistry());
    if (Object.keys(registry).length && !Object.hasOwn(registry, resource)) throw notFound();
    const search = new URLSearchParams(location.searchStr);
    const id = search.get('detail_open') === '0' ? undefined : search.get('id')?.trim();
    const focus = search.get('focus')?.trim() || id;
    throw redirect({
      href: `${recordsHref(resource, { focus })}${hash}`,
      replace: true,
    });
  },
});
