import type { OnboardingStepDefinition } from "../../../../packages/ui/src/onboarding/onboarding-steps";

/**
 * Console Getting started steps (#2259). Each id names its copy under `onboarding.steps` in the
 * console catalogs. The checks mirror what each linked page needs, read from the registries.
 */
export const CONSOLE_ONBOARDING_STEPS: OnboardingStepDefinition[] = [
  { id: "signIn", alwaysComplete: true },
  {
    id: "reviewSettings",
    href: "/settings/request",
    readResources: ["settings_category_registry"],
    commands: ["settings_change_request"],
    // Done once a settings category resolves to an organization-level value.
    completion: {
      resource: "settings_resolution_log",
      filters: { winning_scope_type: "tenant" },
    },
  },
  {
    id: "createShipment",
    href: "/resources/shipments/new",
    readResources: ["shipments"],
    writeResources: ["shipments"],
    completion: { resource: "shipments" },
  },
  {
    id: "setupWebhooks",
    href: "/resources/webhook_sources",
    readResources: ["webhook_sources"],
    writeResources: ["webhook_sources"],
    completion: { resource: "webhook_sources" },
  },
];
