import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { MetricHealthModule } from '@/modules/insights/metric-health';

export const Route = createFileRoute('/insights/metric-health')({
  component: MetricHealthModule,
  head: () => buildRouteHead('/insights/metric-health'),
});
