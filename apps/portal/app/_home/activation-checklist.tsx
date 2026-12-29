"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import type { UiOnboardingReadiness } from "@masarx/api";
import {
  ACTIVATION_CHECKLIST_VERSION,
  activationChecklistDismissalKey,
  activationChecklistItems,
  type ActivationChecklistItemKey,
} from "../../../../packages/ui/src/onboarding/activation-checklist";
import { ActionButton, ActionLink, Card, Icon } from "../_kit";
import { usePortal } from "../_kit/portal-context";

const PATHS: Record<ActivationChecklistItemKey, string> = {
  settings: "/settings/request",
  workflows: "/workflows/bindings",
  connections: "/integrations/mappings",
  labels: "/labels/designer",
};

export function ActivationChecklist({
  readiness,
  unavailable = false,
}: {
  readiness: UiOnboardingReadiness | null;
  unavailable?: boolean;
}) {
  const t = useTranslations("portal.home");
  const { href, userId, organization, scopeType } = usePortal();
  const organizationId = organization?.id ?? "";
  const storageKey = React.useMemo(
    () =>
      activationChecklistDismissalKey(
        userId ?? "",
        organizationId,
        ACTIVATION_CHECKLIST_VERSION,
      ),
    [organizationId, userId],
  );
  const [dismissed, setDismissed] = React.useState(false);

  React.useEffect(() => {
    try {
      localStorage.removeItem("masarx_onboarding_dismissed");
      setDismissed(localStorage.getItem(storageKey) === "1");
    } catch {
      setDismissed(false);
    }
  }, [storageKey]);

  if (
    !organizationId ||
    !userId ||
    !scopeType ||
    scopeType === "platform" ||
    dismissed
  )
    return null;
  if (unavailable || !readiness) {
    return (
      <Card data-testid="portal-activation-checklist-error">
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-semibold">{t("activation.title")}</h2>
          <span className="text-sm text-ui-muted">
            {t("activation.unavailable")}
          </span>
        </div>
      </Card>
    );
  }

  const items = activationChecklistItems(readiness);
  if (!items.length || items.every((item) => item.completed)) return null;
  const done = items.filter((item) => item.completed).length;
  const dismiss = () => {
    try {
      localStorage.setItem(storageKey, "1");
    } catch {
      // Storage is optional. The checklist remains available for this render.
    }
    setDismissed(true);
  };

  return (
    <Card data-testid="portal-activation-checklist">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">{t("activation.title")}</h2>
          <p className="text-sm text-ui-muted">
            {t("activation.progress", { done, total: items.length })}
          </p>
        </div>
        <ActionButton kind="line" size="sm" onClick={dismiss}>
          {t("activation.hide")}
        </ActionButton>
      </div>
      <details open className="mt-3">
        <summary className="sr-only">{t("activation.details")}</summary>
        <ol className="divide-y divide-ui-border/60">
          {items.map((item) => (
            <li key={item.key} className="flex items-center gap-3 py-2">
              <Icon
                name={item.completed ? "check" : "plus"}
                size={16}
                className={
                  item.completed ? "text-ui-success" : "text-ui-subtle"
                }
              />
              <span
                className={
                  item.completed
                    ? "flex-1 text-ui-muted line-through"
                    : "flex-1"
                }
              >
                {t(`activation.steps.${item.key}`)}
              </span>
              {!item.completed ? (
                <ActionLink href={href(PATHS[item.key])} kind="line" size="sm">
                  {t("activation.open")}
                </ActionLink>
              ) : null}
            </li>
          ))}
        </ol>
      </details>
    </Card>
  );
}
