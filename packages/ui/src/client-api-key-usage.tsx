"use client";

import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

export type ApiKeyScopeLabel = {
  key: string;
  label_en: string;
  label_ar: string;
};

// Labels never determine eligibility. The list's rights array is authoritative.
export function apiKeyLabels(
  scopes: ApiKeyScopeLabel[] | undefined,
  locale: string,
  fallback: (key: string) => string,
) {
  const labels = new Map<string, string>();
  for (const scope of scopes ?? []) {
    const en = scope.label_en?.trim();
    const ar = scope.label_ar?.trim();
    labels.set(scope.key, locale.startsWith("ar") ? ar || en : en || ar);
  }
  return (key: string) => labels.get(key) || fallback(key);
}

export type ApiKeyLimits = {
  allowed_cidrs?: string[];
  allowlist_count?: number;
  quota_per_hour?: number | null;
  quota_per_day?: number | null;
  quota_projection?: {
    hour_used?: number;
    day_used?: number;
    last_24h?: number;
    projected_hourly?: number;
  };
};

type Format = (n: number) => string;
type Translate = (key: string) => string;

export function apiKeyFacts(key: ApiKeyLimits, number: Format, t: Translate) {
  const usage = key.quota_projection;
  const rows: [string, number | null | undefined][] = [
    ["hourQuota", key.quota_per_hour],
    ["dayQuota", key.quota_per_day],
    ["hourUsed", usage?.hour_used],
    ["dayUsed", usage?.day_used],
    ["last24", usage?.last_24h],
    ["projected", usage?.projected_hourly],
    ["allowedRanges", key.allowlist_count ?? key.allowed_cidrs?.length],
  ];
  return rows.flatMap(([name, value]) => {
    if (value === undefined) return [];
    const text = value === null ? t("unlimited") : number(value);
    return [{ key: name, label: t(name), value: text }];
  });
}

// The API has no total. Read one extra bucket so a full final page has no Next button.
const PAGE = 10;
const count = z.int().nonnegative();
const history = z.object({
  key_id: z.string(),
  items: z
    .array(
      z.object({
        key_id: z.string(),
        organization_id: z.string(),
        bucket_start: z.iso.datetime({ offset: true }),
        scope_key: z.string(),
        request_count: count,
        allowed_count: count,
        denied_count: count,
      }),
    )
    .max(PAGE + 1),
});

export type UsageArgs = {
  key_id: string;
  organization_id?: string;
  limit: number;
  offset: number;
};

type UsageProps = {
  row: ApiKeyLimits & { id: string };
  organizationId?: string;
  clientId: string;
  userId: string | null;
  load: (args: UsageArgs) => Promise<unknown>;
  t: Translate;
  scopeLabel: Translate;
  number: Format;
  dateTime: (instant: string) => string;
  button: (label: string, click: () => void, disabled: boolean) => ReactNode;
};

const summary = { cursor: "pointer", paddingBlock: 8, fontWeight: 500 };

export function ApiKeyUsage(props: UsageProps) {
  const [open, setOpen] = useState(false);
  const { row, t } = props;
  return (
    <>
      {row.allowed_cidrs?.length ? (
        <details>
          <summary style={summary}>{t("viewRanges")}</summary>
          <ul style={{ overflowWrap: "anywhere" }}>
            {row.allowed_cidrs.map((cidr, i) => (
              <li key={i}>
                <bdi>
                  <code>{cidr}</code>
                </bdi>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {row.quota_projection && (
        <details onToggle={(e) => setOpen(e.currentTarget.open)}>
          <summary style={summary}>{t("history")}</summary>
          {open && <History {...props} />}
        </details>
      )}
    </>
  );
}

function History({
  row,
  organizationId,
  clientId,
  userId,
  load,
  t,
  scopeLabel,
  number,
  dateTime,
  button,
}: UsageProps) {
  const [offset, setOffset] = useState(0);
  const keyId = row.id;
  const query = useQuery({
    queryKey: ["client-api-key-usage", userId, organizationId, clientId, keyId, offset],
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const response = await load({
        key_id: keyId,
        ...(organizationId && { organization_id: organizationId }),
        limit: PAGE + 1,
        offset,
      });
      const page = history.safeParse(response);
      if (
        !page.success ||
        page.data.key_id !== keyId ||
        page.data.items.some(
          (item) => item.key_id !== keyId || (organizationId && item.organization_id !== organizationId),
        )
      ) {
        throw new Error("Invalid API key usage response");
      }
      return page.data.items;
    },
  });
  const items = query.data ?? [];
  if (query.isError) {
    const denied = /client_api_keys:not_allowed\b/.test(query.error?.message);
    return (
      <div role="alert">
        {t(denied ? "historyDenied" : "historyFailed")}
        {!denied && button(t("tryAgain"), () => void query.refetch(), query.isFetching)}
      </div>
    );
  }
  return (
    <div aria-busy={query.isPending} style={{ overflowWrap: "anywhere" }}>
      <div role="status">
        {query.isPending ? (
          t("historyLoading")
        ) : !items.length ? (
          t("historyEmpty")
        ) : (
          <>
            {t("page")} <bdi>{number(1 + offset / PAGE)}</bdi>
          </>
        )}
      </div>
      <ul>
        {items.slice(0, PAGE).map((item) => (
          <li key={JSON.stringify([item.bucket_start, item.scope_key])} style={{ paddingBlock: 6 }}>
            <bdi>{dateTime(item.bucket_start)}</bdi> ·{" "}
            <bdi>{item.scope_key === "*" ? t("unassigned") : scopeLabel(item.scope_key)}</bdi>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 8,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              <span>
                {t("requests")} <bdi>{number(item.request_count)}</bdi>
              </span>
              <span>
                {t("allowedRequests")} <bdi>{number(item.allowed_count)}</bdi>
              </span>
              <span>
                {t("denied")} <bdi>{number(item.denied_count)}</bdi>
              </span>
            </div>
          </li>
        ))}
      </ul>
      {(offset > 0 || items.length > PAGE) && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {button(t("previous"), () => setOffset(offset - PAGE), query.isPending || !offset)}
          {button(t("next"), () => setOffset(offset + PAGE), items.length <= PAGE)}
        </div>
      )}
    </div>
  );
}
