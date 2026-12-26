import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { ReleasesModule } from '@/modules/platform/releases';

export const Route = createFileRoute('/platform/releases')({
  component: ReleasesModule,
  head: () => buildRouteHead('/platform/releases'),
});
