import { createUiServerClient } from "@masarx/api/server";
import {
  EntitlementBanner,
  ReadOnlyGate,
  type EntitlementCopy,
} from "@masarx/ui";
import type { EntitlementSummary } from "@masarx/api";
import { portalPage } from "../_kit/portal-page";

const SAFE_CODES = new Set([
  "42501",
  "P0002",
  "tenant_entitlement_forbidden",
  "tenant_not_found",
]);
const codeOf = (error: unknown) => {
  const code =
    error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : null;
  return typeof code === "string" && SAFE_CODES.has(code)
    ? code
    : "billing_unavailable";
};

export default portalPage(async ({ t }) => {
  let summary: EntitlementSummary | null = null;
  let errorCode: string | null = null;
  try {
    summary = await createUiServerClient().entitlementSummary();
  } catch (error) {
    errorCode = codeOf(error);
  }
  const copy: EntitlementCopy = summary
    ? {
        [summary.state]: {
          title: t(`billing.state.${summary.state}.title`),
          body: t(`billing.state.${summary.state}.body`),
        },
      }
    : {};
  return (
    <main
      className="mx-auto flex w-full max-w-3xl flex-col gap-4 py-6"
      data-testid="portal-billing-page"
    >
      <header>
        <h1 className="text-2xl font-semibold">{t("billing.title")}</h1>
        <p className="text-sm text-ui-muted">{t("billing.subtitle")}</p>
      </header>
      {summary ? (
        <>
          {summary.state === "healthy" ||
          summary.state === "soft_limit" ||
          summary.state === "trial" ? (
            <EntitlementBanner
              summary={summary}
              copy={copy}
              recoveryLabel={t("billing.recovery")}
            />
          ) : null}
          <ReadOnlyGate
            summary={summary}
            copy={copy}
            recoveryLabel={t("billing.recovery")}
          >
            <section
              className="rounded-2xl border border-ui-border bg-ui-surface p-4"
              aria-labelledby="billing-usage-heading"
            >
              <h2
                id="billing-usage-heading"
                className="text-base font-semibold"
              >
                {t("billing.usage")}
              </h2>
              <ul className="mt-3 grid gap-2 sm:grid-cols-2">
                {summary.usage.map((item) => (
                  <li
                    key={item.key}
                    className="rounded-xl border border-ui-border px-3 py-2 text-sm"
                  >
                    <div className="font-medium">
                      <bdi>{item.name_en ?? item.key}</bdi>
                    </div>
                    <div className="text-ui-muted">
                      {t("billing.used", { used: item.used ?? 0 })}
                      {item.limit == null
                        ? ""
                        : ` ${t("billing.limit", { limit: item.limit })}`}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          </ReadOnlyGate>
        </>
      ) : (
        <section
          role="alert"
          className="rounded-2xl border border-ui-border bg-ui-surface p-6"
        >
          <h2 className="font-semibold">{t("billing.errorTitle")}</h2>
          <p className="mt-1 text-sm text-ui-muted">{t("billing.errorBody")}</p>
          {errorCode ? (
            <p className="mt-2 text-xs text-ui-subtle">
              {t("billing.errorCode", { code: errorCode })}
            </p>
          ) : null}
        </section>
      )}
    </main>
  );
});
