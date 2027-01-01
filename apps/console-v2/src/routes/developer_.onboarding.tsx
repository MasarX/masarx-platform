import { createFileRoute } from '@tanstack/react-router';
import { Onboarding } from '@/modules/developer/Onboarding';

// The trailing underscore keeps this page independent of the hub layout and loader.
export const Route = createFileRoute('/developer_/onboarding')({
  component: Onboarding,
});
