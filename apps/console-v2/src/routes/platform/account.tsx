import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { AccountModule } from '@/modules/platform/account';

export const Route = createFileRoute('/platform/account')({
  component: AccountModule,
  head: () => buildRouteHead('/platform/account'),
});
