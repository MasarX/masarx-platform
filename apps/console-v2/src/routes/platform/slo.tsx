import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { SloDashboardModule } from '@/modules/platform/slo-dashboard';

export const Route = createFileRoute('/platform/slo')({
  component: SloDashboardModule,
  head: () => buildRouteHead('/platform/slo'),
});
