import * as React from "react";
import type { EntitlementState, EntitlementSummary } from "@masarx/api";
import { isEntitlementOperationAllowed } from "../../api/src/entitlements";

const DEFAULT_TITLES: Record<EntitlementState, string> = {
  healthy: "Your plan is active",
  soft_limit: "You are close to a plan limit",
  hard_limit: "A plan limit has been reached",
  trial: "Your trial is active",
  past_due: "Payment is past due",
  suspended: "Your plan is suspended",
};
export type EntitlementCopy = Partial<
  Record<EntitlementState, { title: string; body: string }>
>;

export function EntitlementBanner({
  summary,
  copy,
  recoveryLabel = "Review billing",
  onRecovery,
}: {
  summary: Pick<EntitlementSummary, "state" | "recovery_href">;
  copy?: EntitlementCopy;
  recoveryLabel?: string;
  onRecovery?: () => void;
}) {
  const text = copy?.[summary.state] ?? {
    title: DEFAULT_TITLES[summary.state],
    body: "Review your plan and usage to continue.",
  };
  return (
    <section
      className={`entitlement-banner entitlement-banner--${summary.state}`}
      role={summary.state === "healthy" ? undefined : "status"}
      aria-live={summary.state === "healthy" ? undefined : "polite"}
      data-entitlement-state={summary.state}
    >
      <div>
        <strong>{text.title}</strong>
        <p>{text.body}</p>
      </div>
      {summary.state !== "healthy" ? (
        <a
          href={summary.recovery_href}
          onClick={onRecovery}
          className="entitlement-banner__action"
        >
          {recoveryLabel}
        </a>
      ) : null}
    </section>
  );
}

export function ReadOnlyGate({
  summary,
  children,
  copy,
  recoveryLabel = "Review billing",
}: {
  summary: Pick<EntitlementSummary, "state" | "recovery_href">;
  children: React.ReactNode;
  copy?: EntitlementCopy;
  recoveryLabel?: string;
}) {
  const blocked = !isEntitlementOperationAllowed(summary.state, "write");
  if (!blocked) return <>{children}</>;
  return (
    <div
      className="entitlement-read-only"
      data-entitlement-state={summary.state}
      role="region"
      aria-label={textFor(summary, copy).title}
    >
      <EntitlementBanner
        summary={summary}
        copy={copy}
        recoveryLabel={recoveryLabel}
      />
      <div
        aria-disabled="true"
        className="entitlement-read-only__content"
        inert={true}
        onClickCapture={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onSubmitCapture={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </div>
    </div>
  );
}

function textFor(
  summary: Pick<EntitlementSummary, "state" | "recovery_href">,
  copy?: EntitlementCopy,
) {
  return (
    copy?.[summary.state] ?? {
      title: DEFAULT_TITLES[summary.state],
      body: "Review your plan and usage to continue.",
    }
  );
}
