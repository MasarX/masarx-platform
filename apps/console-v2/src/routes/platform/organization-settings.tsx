import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { OrganizationSettingsModule } from '@/modules/platform/organization-settings';

export const Route = createFileRoute('/platform/organization-settings')({
  component: OrganizationSettingsModule,
  head: () => buildRouteHead('/platform/organization-settings'),
});
