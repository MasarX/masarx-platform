import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { RequestsModule } from '@/modules/workflows/requests';

export const Route = createFileRoute('/workflows/requests')({
  component: RequestsModule,
  head: () => buildRouteHead('/workflows/requests'),
});
