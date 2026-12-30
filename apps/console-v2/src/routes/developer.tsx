import { createFileRoute } from '@tanstack/react-router';
import { buildRouteHead } from '@/lib/route-meta';
import { DeveloperHub } from '@/modules/developer/DeveloperHub';

export const Route = createFileRoute('/developer')({
  component: DeveloperHub,
  head: () => buildRouteHead('/developer'),
});
