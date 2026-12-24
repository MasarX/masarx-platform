import {
  hasCapability,
  type UiCommandDefinition,
  type UiReadRegistry,
} from "@masarx/api";
import {
  normalizeDashboardCommands,
  resolveDashboardResourceReadState,
} from "../dashboard-utils";
import type { SyntheticMetricQuery } from "../metrics-fetch";

/**
 * One Getting started step, as configuration (#2259). A step is offered only when the signed-in
 * role passes every check it names, judged from the same ui_me capabilities, read registry and
 * command registry the dashboard command center uses. Server access is unchanged: this only
 * decides what the checklist offers.
 */
export type OnboardingStepDefinition = {
  id: string;
  /** Page the step opens; a step without one is informational and never shows a checklist alone. */
  href?: string;
  /** Registry resources the role must be able to read. */
  readResources?: string[];
  /** Registry resources whose write capability the role must hold. */
  writeResources?: string[];
  /** Registry commands whose capability the role must hold. */
  commands?: string[];
  /** Done once this registry read counts at least one row; unreadable or unknown stays not done. */
  completion?: SyntheticMetricQuery;
  /** Done by definition, such as signing in. */
  alwaysComplete?: boolean;
};

export type ResolvedOnboardingStep = {
  id: string;
  href: string | null;
  completed: boolean;
};

export type OnboardingAccess = {
  capabilities: Set<string>;
  readRegistry: UiReadRegistry | null | undefined;
  commands: UiCommandDefinition[];
};

const readAllowed = (resourceKey: string, access: OnboardingAccess) =>
  resolveDashboardResourceReadState(
    resourceKey,
    access.readRegistry,
    access.capabilities,
  ).readAllowed;

const writeAllowed = (resourceKey: string, access: OnboardingAccess) => {
  const { resource } = resolveDashboardResourceReadState(
    resourceKey,
    access.readRegistry,
    access.capabilities,
  );
  const capability = resource?.capability_write ?? null;
  return Boolean(capability) && hasCapability(access.capabilities, capability);
};

const completionMetricKey = (stepId: string) => `onboarding.${stepId}`;

/**
 * The steps this role can act on, in definition order. Empty when no step with a page is left,
 * so a role with nothing to set up sees no checklist.
 */
export function selectOnboardingSteps(
  definitions: OnboardingStepDefinition[],
  access: OnboardingAccess,
): OnboardingStepDefinition[] {
  const commands = new Map(
    normalizeDashboardCommands(access.commands).map((command) => [
      command.key,
      command,
    ]),
  );
  const commandAllowed = (key: string) => {
    const command = commands.get(key.trim().toLowerCase());
    return Boolean(command) && hasCapability(access.capabilities, command?.capability);
  };
  const visible = definitions.filter(
    (step) =>
      (step.readResources ?? []).every((key) => readAllowed(key, access)) &&
      (step.writeResources ?? []).every((key) => writeAllowed(key, access)) &&
      (step.commands ?? []).every(commandAllowed),
  );
  return visible.some((step) => Boolean(step.href)) ? visible : [];
}

/** Completion reads for the given steps, limited to registry resources the role can read. */
export function buildOnboardingCompletionQueries(
  steps: OnboardingStepDefinition[],
  access: OnboardingAccess,
): Record<string, SyntheticMetricQuery> {
  const queries: Record<string, SyntheticMetricQuery> = {};
  steps.forEach((step) => {
    if (step.alwaysComplete || !step.completion) return;
    if (!readAllowed(step.completion.resource, access)) return;
    queries[completionMetricKey(step.id)] = step.completion;
  });
  return queries;
}

export function resolveOnboardingSteps(
  steps: OnboardingStepDefinition[],
  counts: Map<string, number | null>,
): ResolvedOnboardingStep[] {
  return steps.map((step) => {
    const count = counts.get(completionMetricKey(step.id));
    return {
      id: step.id,
      href: step.href ?? null,
      completed:
        step.alwaysComplete === true || (typeof count === "number" && count > 0),
    };
  });
}
