"use client";

import * as React from "react";
import { createUiClient } from "@masarx/api";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";

export function SupportAccessAlert({ userId, organizationId, scopeType }: { userId: string | null; organizationId: string | null; scopeType: string | null }) {
  const t = useTranslations("portal.frame.supportAccess");
  const client = React.useMemo(() => createUiClient(), []);
  const { data: alert, refetch } = useQuery({
    queryKey: ["portal-support-access", userId, organizationId, scopeType],
    queryFn: () => client.tenantSupportAlert(),
    enabled: Boolean(userId && organizationId) && scopeType === "tenant",
    refetchInterval: 30_000,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => client.revokeTenantSupport(id),
    onSuccess: () => refetch(),
  });
  if (!userId || !alert?.active || !organizationId || scopeType !== "tenant") return null;
  return (
    <div role="alert" data-testid="portal-support-access-alert" className="mx-4 mt-4 flex flex-wrap items-center gap-3 rounded-xl border border-ui-accent bg-ui-surface px-4 py-3 text-sm text-ui-ink lg:mx-6">
      <span className="flex-1">{t("text", { name: alert.staff_name?.trim() || t("supportTeam"), reason: alert.reason ?? t("reason") })}</span>
      {revoke.isError && <span>{t("revokeFailed")}</span>}
      <button type="button" disabled={revoke.isPending} onClick={() => revoke.mutate(organizationId)} className="rounded-lg border border-ui-border px-3 py-2 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent">{t("revoke")}</button>
    </div>
  );
}
