import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { PlansModule } from '@/modules/billing/plans';

export const Route = createFileRoute('/platform/plans')({
  component: PlansModule,
  head: () => buildRouteHead('/platform/plans'),
});
