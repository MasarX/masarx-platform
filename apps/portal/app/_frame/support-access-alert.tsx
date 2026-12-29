"use client";

import * as React from "react";
import { createUiClient } from "@masarx/api";
import { useTranslations } from "next-intl";

export function SupportAccessAlert({ organizationId, scopeType }: { organizationId: string | null; scopeType: string | null }) {
  const t = useTranslations("portal.frame.supportAccess");
  const [alert, setAlert] = React.useState<{ active: boolean; staff_name?: string; reason?: string } | null>(null);
  const [pending, setPending] = React.useState(false);
  React.useEffect(() => {
    if (!organizationId || scopeType !== "tenant") return;
    let mounted = true;
    void createUiClient().tenantSupportAlert().then((value) => { if (mounted) setAlert(value); }).catch(() => undefined);
    return () => { mounted = false; };
  }, [organizationId, scopeType]);
  if (!alert?.active || !organizationId || scopeType !== "tenant") return null;
  const revoke = async () => {
    setPending(true);
    try { await createUiClient().revokeTenantSupport(organizationId); setAlert({ active: false }); }
    finally { setPending(false); }
  };
  return (
    <div role="alert" data-testid="portal-support-access-alert" className="mx-4 mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-ui-accent bg-ui-surface px-4 py-3 text-sm text-ui-ink lg:mx-6">
      <span className="flex-1">{t("text", { staff: alert.staff_name ?? t("supportTeam"), reason: alert.reason ?? t("reason") })}</span>
      <button type="button" disabled={pending} onClick={() => void revoke()} className="rounded-lg border border-ui-border px-3 py-2 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent">{t("revoke")}</button>
    </div>
  );
}
