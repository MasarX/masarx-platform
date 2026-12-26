import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { OverlapsModule } from '@/modules/workflows/overlaps';

export const Route = createFileRoute('/workflows/overlaps')({
  component: OverlapsModule,
  head: () => buildRouteHead('/workflows/overlaps'),
});
