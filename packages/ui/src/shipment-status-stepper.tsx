"use client";

import { cn } from "./utils";
import { createUiTranslator } from "./i18n";
import { labelFromKey } from "./resource-query";
import {
  DEFAULT_STEP_I18N_KEYS,
  DEFAULT_ALIASES,
  DEFAULT_FAILURE_STATUSES,
} from "./status-defaults";

/**
 * A single lifecycle step for the shipment stepper.
 * Resolved server-side via {@link resolveStatusConfig} from lookup_values metadata.
 */
export type ShipmentLifecycleStep = { key: string; label: string };

/**
 * Build the default lifecycle steps with i18n labels.
 * Order matters: each index represents the progression stage.
 */
function buildDefaultSteps(t: ReturnType<typeof createUiTranslator>): ShipmentLifecycleStep[] {
  return Object.entries(DEFAULT_STEP_I18N_KEYS).map(([key, i18nKey]) => ({
    key,
    label: t.has?.(i18nKey) ? t(i18nKey) : labelFromKey(key),
  }));
}

/* Aliases and failure statuses imported from status-defaults SSOT. */

/**
 * Map raw shipment status values to the closest lifecycle step.
 * Statuses not in the lifecycle (e.g. cancelled, returned) resolve
 * to their nearest logical position for display purposes.
 */
function resolveLifecycleIndex(
  status: string | null | undefined,
  steps: ShipmentLifecycleStep[],
  aliases: Readonly<Record<string, string>>,
): number {
  if (!status) return 0;
  const normalized = status.trim().toLowerCase();

  const directIndex = steps.findIndex(
    (step) => step.key === normalized,
  );
  if (directIndex >= 0) return directIndex;

  const aliasKey = Object.hasOwn(aliases, normalized) ? aliases[normalized] : null;
  if (aliasKey) {
    return Math.max(0, steps.findIndex((step) => step.key === aliasKey));
  }

  return 0;
}

/** Check whether a status is a terminal failure. */
function isFailureStatus(
  status: string | null | undefined,
  failureStatuses: readonly string[],
): boolean {
  if (!status) return false;
  const normalized = status.trim().toLowerCase();
  return failureStatuses.includes(normalized);
}

type ShipmentStatusStepperProps = {
  /** The raw shipment status value from the record. */
  status: string | null | undefined;
  className?: string;
  testIdPrefix?: string;
  /** Override lifecycle steps (DB-driven). Falls back to built-in defaults. */
  steps?: ShipmentLifecycleStep[];
  /** Override alias mappings (DB-driven). Falls back to built-in defaults. */
  aliases?: Record<string, string>;
  /** Override failure statuses (DB-driven). Falls back to built-in defaults. */
  failureStatuses?: string[];
};

/**
 * Visual stepper showing the standard shipment lifecycle.
 * Completed steps show a green check, the current step pulses,
 * and future steps are gray outlines.
 */
export function ShipmentStatusStepper({
  status,
  className,
  testIdPrefix,
  steps: stepsProp,
  aliases: aliasesProp,
  failureStatuses: failureStatusesProp,
}: ShipmentStatusStepperProps) {
  const t = createUiTranslator("ui.shipmentStepper");
  const steps = stepsProp ?? buildDefaultSteps(t);
  const aliases = aliasesProp ?? DEFAULT_ALIASES;
  const failureStatuses = failureStatusesProp ?? DEFAULT_FAILURE_STATUSES;

  const currentIndex = resolveLifecycleIndex(status, steps, aliases);
  const isFailed = isFailureStatus(status, failureStatuses);
  // Reaching the last step (delivered) completes the lifecycle, so it shows a check, not a step number.
  const reachedFinalStep = steps.length > 1 && currentIndex === steps.length - 1 && !isFailed;

  return (
    <div
      className={cn("w-full", className)}
      data-testid={testIdPrefix ? `${testIdPrefix}-status-stepper` : undefined}
      role="group"
      aria-label={t("ariaLabel")}
    >
      <div className="flex items-start justify-between">
        {steps.map((step, index) => {
          const isCompleted = index < currentIndex || (reachedFinalStep && index === currentIndex);
          const isCurrent = index === currentIndex && !isCompleted;
          const isFuture = index > currentIndex;

          return (
            // min-w-0 keeps the step slots equal, so a long wrapped label cannot
            // widen its slot and squeeze a neighboring connector to 0 px on phones (#2577).
            <div
              key={step.key}
              className="flex min-w-0 flex-1 items-start"
              data-testid={
                testIdPrefix
                  ? `${testIdPrefix}-status-step-${step.key}`
                  : undefined
              }
            >
              {/* Step circle. min-w-0 lets the column yield space to the connector; a long word
                  stays whole and hangs centered under the circle instead of breaking. */}
              <div className="flex min-w-0 flex-col items-center">
                <div
                  className={cn(
                    "flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-2 text-xs font-semibold transition-all",
                    isCompleted &&
                      "border-[rgb(var(--ui-success))] bg-[rgb(var(--ui-success))] text-ui-surface",
                    isCurrent &&
                      !isFailed &&
                      "border-ui-accent bg-ui-accent-soft text-ui-ink ring-4 ring-ui-accent/20",
                    isCurrent &&
                      isFailed &&
                      "border-[rgb(var(--ui-warning))] bg-[rgb(var(--ui-warning)/0.12)] text-[rgb(var(--ui-warning))] ring-4 ring-[rgb(var(--ui-warning)/0.2)]",
                    isFuture &&
                      "border-ui-border/60 bg-ui-surface text-ui-muted"
                  )}
                  aria-current={index === currentIndex ? "step" : undefined}
                >
                  {isCompleted ? (
                    <svg
                      viewBox="0 0 20 20"
                      fill="currentColor"
                      className="h-4 w-4"
                      aria-hidden="true"
                    >
                      <path
                        fillRule="evenodd"
                        d="M16.704 4.153a.75.75 0 0 1 .143 1.052l-8 10.5a.75.75 0 0 1-1.127.075l-4.5-4.5a.75.75 0 0 1 1.06-1.06l3.894 3.893 7.48-9.817a.75.75 0 0 1 1.05-.143Z"
                        clipRule="evenodd"
                      />
                    </svg>
                  ) : (
                    <span>{index + 1}</span>
                  )}
                </div>
                <span
                  className={cn(
                    "mt-1.5 text-center text-xs leading-tight",
                    isCompleted && "font-medium text-[rgb(var(--ui-success))]",
                    isCurrent && !isFailed && "font-semibold text-ui-accent",
                    isCurrent && isFailed && "font-semibold text-[rgb(var(--ui-warning))]",
                    isFuture && "text-ui-muted"
                  )}
                >
                  {step.label}
                </span>
              </div>

              {/* Connector line (not after the last step), centered on the h-8 (2rem) circle.
                  min-w-3 keeps it visible however long the labels are (#2577). */}
              {index < steps.length - 1 ? (
                <div
                  className={cn(
                    "mx-1 mt-4 h-0.5 min-w-3 flex-1 -translate-y-1/2 rounded-full transition-colors",
                    index < currentIndex
                      ? "bg-[rgb(var(--ui-success))]"
                      : "bg-ui-border/40"
                  )}
                  aria-hidden="true"
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
