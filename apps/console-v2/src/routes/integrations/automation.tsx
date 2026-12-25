import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { AutomationModule } from '@/modules/integrations/automation';

export const Route = createFileRoute('/integrations/automation')({
  component: AutomationModule,
  head: () => buildRouteHead('/integrations/automation'),
});
