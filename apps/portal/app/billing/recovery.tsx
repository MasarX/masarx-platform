"use client";

import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { canWriteOperations } from "@masarx/api";
import { ActionButton, ActionLink, Card, Notice, PageHead, Screen, buttonClasses } from "../_kit";
import { useFormat } from "../_kit/format";
import type { BillingAccess } from "./access";
import type { BillingView } from "./overview";

function Retry() {
  const t = useTranslations("portal.billing");
  const router = useRouter();
  return <ActionButton icon="refresh" onClick={() => router.refresh()}>{t("retry")}</ActionButton>;
}

export function PortalRecovery({ access, children }: { access: BillingAccess; children: ReactNode }) {
  const t = useTranslations("portal.billing");
  const titles = useTranslations("portal.frame.titles");
  if (access.state === "healthy") return <>{children}</>;
  const blocked = !canWriteOperations(access.state);
  return (
    <>
      <Notice
        className="mb-4"
        tone={blocked ? "danger" : "warning"}
        role={blocked ? "alert" : "status"}
        actions={access.canRead ? <ActionLink href="/billing" kind="main" icon="wallet">{titles("billing")}</ActionLink> : blocked ? <Retry /> : null}
      >
        {t(access.state ?? "failed")} {!access.canManage && t("contact")}
      </Notice>
      {blocked ? <div inert>{children}</div> : children}
    </>
  );
}

export function BillingScreen({ view }: { view: BillingView }) {
  const t = useTranslations("portal.billing");
  const titles = useTranslations("portal.frame.titles");
  const { number } = useFormat();
  const failed = view.outcome === "failed";
  const denied = view.outcome === "denied";
  return (
    <Screen narrow>
      <PageHead title={titles("billing")} actions={view.manageUrl ? (
        <a className={buttonClasses("main") + " whitespace-normal text-center"} href={view.manageUrl} rel="noreferrer">{t("manage")}</a>
      ) : null} />
      <Notice
        role={failed ? "alert" : "status"}
        tone={denied ? "warning" : failed || !canWriteOperations(view.state) ? "danger" : view.state === "healthy" ? "success" : "warning"}
        actions={failed || !canWriteOperations(view.state) ? <Retry /> : null}
      >
        {failed ? t("failed") : view.state && t(view.state)}{" "}
        {denied && t("denied")} {view.manageUrl === null && t("unconfigured")} {!view.manageUrl && t("contact")}
      </Notice>
      {view.outcome === "ready" && (
        <Card title={view.plan ? <bdi className="break-words">{view.plan}</bdi> : t("noPlan")}>
          <h2 className="font-semibold">{t("usage")}</h2>
          {view.usage?.length ? (
            <dl className="divide-y divide-ui-border">
              {view.usage.map(item => (
                <div key={item.key} className="flex flex-wrap justify-between gap-2 py-3">
                  <dt className="min-w-0 break-words"><bdi>{item.name}</bdi></dt>
                  <dd className="tabular-nums">
                    {item.used == null ? t("unavailable") : <bdi>{number(item.used)}</bdi>}
                    {item.limit != null && <> / <bdi>{number(item.limit)}</bdi></>}
                  </dd>
                </div>
              ))}
            </dl>
          ) : <p>{t("empty")}</p>}
        </Card>
      )}
    </Screen>
  );
}
