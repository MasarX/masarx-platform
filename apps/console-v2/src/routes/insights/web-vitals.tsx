import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { WebVitalsModule } from '@/modules/insights/web-vitals';

export const Route = createFileRoute('/insights/web-vitals')({
  component: WebVitalsModule,
  head: () => buildRouteHead('/insights/web-vitals'),
});
