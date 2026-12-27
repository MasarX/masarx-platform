import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { RecordsListModule } from '@/modules/platform/records/list';

export const Route = createFileRoute('/platform/records/$resource')({
  component: RecordsListPage,
  head: () => buildRouteHead('/platform/records'),
});

function RecordsListPage() {
  return <RecordsListModule resourceKey={Route.useParams().resource} />;
}
