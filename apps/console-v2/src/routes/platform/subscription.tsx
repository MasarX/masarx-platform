import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { SubscriptionModule } from '@/modules/billing/subscription';

export const Route = createFileRoute('/platform/subscription')({
  component: SubscriptionModule,
  head: () => buildRouteHead('/platform/subscription'),
});
