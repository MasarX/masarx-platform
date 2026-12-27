import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { RecordsIndexModule } from '@/modules/platform/records/index-page';

export const Route = createFileRoute('/platform/records/')({
  component: RecordsIndexModule,
  head: () => buildRouteHead('/platform/records'),
});
