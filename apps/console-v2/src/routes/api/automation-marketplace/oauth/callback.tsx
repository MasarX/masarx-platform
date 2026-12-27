import { createFileRoute } from '@tanstack/react-router';
import { AutomationSignInReturn } from '@/modules/integrations/automation-sign-in-return';

// Not a server endpoint: the database fixes this path as the address a provider returns the browser to.
export const Route = createFileRoute('/api/automation-marketplace/oauth/callback')({
  component: AutomationSignInReturn,
});
