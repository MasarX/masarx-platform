import type {
  UiOnboardingReadiness,
  UiOnboardingReadinessComponent,
} from "@masarx/api";

export const ACTIVATION_CHECKLIST_VERSION = "activation-v1";

export type ActivationChecklistItemKey =
  "settings" | "workflows" | "connections" | "labels";
export type ActivationChecklistItem = {
  key: ActivationChecklistItemKey;
  completed: boolean;
};

function componentIsReady(
  component: UiOnboardingReadinessComponent | null | undefined,
): boolean {
  if (!component) return false;
  if (component.healthy === true) return true;
  const status = String(component.status ?? "").toLowerCase();
  return (
    ["ready", "healthy", "active", "complete", "completed"].includes(status) &&
    (component.blocking_count ?? 0) === 0
  );
}

/** Convert the canonical server readiness snapshot into the compact activation steps shared by home surfaces. */
export function activationChecklistItems(
  readiness: UiOnboardingReadiness,
): ActivationChecklistItem[] {
  const items: ActivationChecklistItem[] = [
    {
      key: "settings",
      completed: componentIsReady(readiness.settings_defaults),
    },
    {
      key: "workflows",
      completed: componentIsReady(readiness.workflow_bindings),
    },
    {
      key: "connections",
      completed: componentIsReady(readiness.integration_plugins),
    },
  ];
  if (readiness.label_design)
    items.push({
      key: "labels",
      completed: componentIsReady(readiness.label_design),
    });
  return items;
}

export function activationChecklistDismissalKey(
  userId: string,
  organizationId: string,
  version = ACTIVATION_CHECKLIST_VERSION,
): string {
  return `masarx_activation_checklist:${version}:${userId}:${organizationId}`;
}
