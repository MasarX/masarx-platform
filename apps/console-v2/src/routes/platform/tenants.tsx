import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { TenantsModule } from '@/modules/platform/tenants';

export const Route = createFileRoute('/platform/tenants')({
  component: TenantsModule,
  head: () => buildRouteHead('/platform/tenants'),
});
