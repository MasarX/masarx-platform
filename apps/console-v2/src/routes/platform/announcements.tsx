import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { AnnouncementsModule } from '@/modules/platform/announcements';
export const Route = createFileRoute('/platform/announcements')({
  component: AnnouncementsModule,
  head: () => buildRouteHead('/platform/announcements'),
});
