import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { HealthPage } from '@/modules/integrations/health-page';

export const Route = createFileRoute('/integrations/health')({
  component: HealthPage,
  head: () => buildRouteHead('/integrations/health'),
});
