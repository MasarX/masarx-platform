import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { ComponentHealthModule } from '@/modules/platform/component-health';

export const Route = createFileRoute('/platform/component-health')({
  component: ComponentHealthModule,
  head: () => buildRouteHead('/platform/component-health'),
});
