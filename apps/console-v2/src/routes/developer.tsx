import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { DeveloperHubModule } from '@/modules/developer/developer-hub';

export const Route = createFileRoute('/developer')({
  component: DeveloperHubModule,
  head: () => buildRouteHead('/developer'),
});
