import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { CrossTenantExportsModule } from '@/modules/platform/cross-tenant-exports';
export const Route = createFileRoute('/platform/exports')({
  component: CrossTenantExportsModule,
  head: () => buildRouteHead('/platform/exports'),
});
