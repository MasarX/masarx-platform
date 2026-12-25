"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError } from "@masarx/ui/client";
import type { Tone } from "../../_kit";
import { intlLocale, useFormat, usePortal } from "../../_kit/client";
import { loadCompanyNames } from "../_partner/queries";
import { isUuid, MarketplaceError, rec, recs, str, type Rec } from "./records";

const TONES: Record<string, Tone> = {
  negotiation: "info",
  submitted: "info",
  executing: "info",
  in_execution: "info",
  materialized: "info",
  provider_accepted: "info",
  open: "neutral",
  awarded: "success",
  accepted: "success",
  active: "success",
  approved: "success",
  completed: "success",
  settled: "success",
  resolved: "success",
  award_pending_acceptance: "warning",
  pending_acceptance: "warning",
  countered: "warning",
  pending: "warning",
  under_review: "warning",
  in_review: "warning",
  on_hold: "warning",
  expired: "danger",
  rejected: "danger",
  disputed: "danger",
  suspended: "danger",
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const CODE = /^[a-z0-9]+(_[a-z0-9]+)*$/;
const readable = (key: string) => {
  const text = key.replace(/_/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

type StatusGroup =
  "request" | "offer" | "work" | "contract" | "dispute" | "partner";

/**
 * Words for configured things. The organization's own label wins; Arabic pages use the built-in Arabic word
 * when that label has no Arabic letters. A code nobody named still reads as words.
 */
export function useWords() {
  const t = useTranslations("portal.marketplace");
  const locale = useLocale();
  const format = useFormat();
  return React.useMemo(() => {
    const pick = (group: string, key: string, configured?: unknown) => {
      const own = str(configured);
      const path = `${group}.${key}`;
      const known = CODE.test(key) && t.has(path) ? t(path) : "";
      if (
        own &&
        !(locale.startsWith("ar") && known && !/[\u0600-\u06ff]/.test(own))
      )
        return own;
      return known || readable(key);
    };
    const value = (input: unknown): string => {
      if (input === null || input === undefined || input === "") return "";
      if (typeof input === "boolean") return t(input ? "yes" : "no");
      if (typeof input === "number") return format.number(input);
      if (Array.isArray(input)) {
        const parts = input
          .filter((entry) => typeof entry !== "object")
          .map(value)
          .filter(Boolean);
        // Commas, not "and": an Arabic "and" sticks to a Latin name beside it.
        return parts.join(locale.startsWith("ar") ? "، " : ", ");
      }
      if (typeof input !== "string") return "";
      if (ISO_DATE.test(input)) return format.date(input);
      if (ISO_TIME.test(input)) return format.dateTime(input);
      if (CODE.test(input) && t.has(`values.${input}`))
        return t(`values.${input}`);
      return input.includes("_") && CODE.test(input) ? readable(input) : input;
    };
    const duration = (amount: number, unit: string) =>
      new Intl.NumberFormat(intlLocale(locale), {
        style: "unit",
        unit,
        unitDisplay: "long",
      }).format(amount);
    return {
      status: (
        group: StatusGroup,
        input: unknown,
      ): { label: string; tone: Tone } => {
        const key = str(input).toLowerCase();
        return {
          label: key ? pick(`status.${group}`, key) : "",
          tone:
            group === "partner" && key === "pending"
              ? "warning"
              : (TONES[key] ?? "neutral"),
        };
      },
      kind: (key: unknown, label?: unknown) =>
        str(key) ? pick("kinds", str(key), label) : "",
      field: (key: string, label?: unknown) => pick("fields", key, label),
      choice: (key: string, label?: unknown) => pick("values", key, label),
      partnerType: (key: unknown) =>
        str(key) ? pick("partnerTypes", str(key)) : "",
      category: (key: unknown) =>
        str(key) ? pick("categories", str(key)) : "",
      value,
      /** "4 hours" or "3 days"; empty once the moment has passed. */
      timeLeft: (until: unknown): string => {
        const minutes = Math.floor(
          (Date.parse(str(until)) - Date.now()) / 60_000,
        );
        if (!(minutes > 0)) return "";
        const [amount, unit] =
          minutes < 60
            ? [minutes, "minute"]
            : minutes < 48 * 60
              ? [Math.floor(minutes / 60), "hour"]
              : [Math.floor(minutes / 1440), "day"];
        return duration(amount, unit);
      },
      hours: (amount: number) => duration(amount, "hour"),
      price: (offer: Rec) =>
        format.money(rec(offer.pricing).amount, rec(offer.pricing).currency),
      per: (offer: Rec) => {
        const basis = str(rec(offer.pricing).rate_basis);
        return basis ? pick("rates", basis) : "";
      },
      /** Says what to do next; an answer the server gave a name to gets its own sentence. */
      error: (error: unknown, fallback: string) => {
        if (error instanceof MarketplaceError)
          return error.code && t.has(`errors.${error.code}`)
            ? t(`errors.${error.code}`)
            : formatUiError(error.record, fallback);
        return formatUiError(error, fallback);
      },
    };
  }, [format, locale, t]);
}

export type Words = ReturnType<typeof useWords>;

export type RequestKind = {
  key: string;
  label: string;
  description: string;
  schema: unknown;
};

export function useCatalog() {
  const { organization } = usePortal();
  const query = useQuery({
    queryKey: ["marketplace-kinds", organization?.id],
    queryFn: () =>
      createUiClient().marketplaceRequestKindCatalog({
        context: { organization_id: organization?.id ?? null },
        includeInactive: false,
      }),
  });
  const kinds = React.useMemo<RequestKind[]>(
    () =>
      recs(query.data?.request_kinds)
        .filter((kind) => str(kind.kind_key))
        .map((kind) => ({
          key: str(kind.kind_key),
          label: str(kind.label),
          description: str(kind.description),
          schema: kind.payload_schema,
        })),
    [query.data],
  );
  const hours = Number(
    rec(rec(query.data?.request_policy).request_defaults).expire_hours,
  );
  /** What the kind calls one of its own fields. */
  const fieldTitle = React.useCallback(
    (kindKey: unknown, key: string) =>
      rec(
        rec(rec(kinds.find((kind) => kind.key === kindKey)?.schema).properties)[
          key
        ],
      ).title,
    [kinds],
  );
  return {
    ...query,
    kinds,
    fieldTitle,
    closingHours: hours > 0 ? hours : null,
  };
}

/** Names for the ids that lists and workspaces carry. Ids nobody may read stay without a name. */
export function useNames(
  resource: "marketplace_participants" | "marketplace_requests",
) {
  const { can, organization } = usePortal();
  const [names, setNames] = React.useState<Record<string, string>>({});
  const asked = React.useRef(new Set<string>());
  const load = React.useCallback(
    (ids: unknown[]) => {
      const next = [...new Set(ids.map(str))].filter(
        (id) => id && !asked.current.has(id),
      );
      if (!next.length) return;
      next.forEach((id) => asked.current.add(id));
      const read =
        resource === "marketplace_participants"
          ? loadCompanyNames(next, organization, can).then((names) =>
              Object.fromEntries(names),
            )
          : createUiClient()
              .listResource(
                resource,
                {
                  type: "group",
                  op: "and",
                  rules: [{ type: "rule", key: "id", op: "eq", value: next }],
                },
                200,
                0,
                null,
              )
              .then((page) =>
                Object.fromEntries(
                  (page.items ?? []).map((row) => [
                    str(row.id),
                    str(row.title) || str(row.name),
                  ]),
                ),
              );
      read
        .then((found) =>
          setNames((current) => ({
            ...current,
            ...Object.fromEntries(next.map((id) => [id, ""])),
            ...found,
          })),
        )
        .catch(() => {
          next.forEach((id) => asked.current.delete(id));
          setNames((current) => ({
            ...Object.fromEntries(next.map((id) => [id, ""])),
            ...current,
          }));
        });
    },
    [can, organization, resource],
  );
  const name = React.useCallback(
    (id: unknown) =>
      names[str(id)] ||
      (str(id) && str(id) === organization?.id
        ? (organization.name ?? "")
        : ""),
    [names, organization],
  );
  /** Still being read: show nothing yet, rather than a stand-in that changes a moment later. */
  const loading = React.useCallback(
    (id: unknown) => Boolean(str(id)) && !(str(id) in names),
    [names],
  );
  return { load, name, loading };
}

export const workspaceKey = (id: string) => ["marketplace-request", id];

export function useWorkspace(id: string) {
  return useQuery({
    queryKey: workspaceKey(id),
    enabled: isUuid(id),
    queryFn: async () =>
      (await createUiClient().marketplaceRequestWorkspace({
        requestId: id,
      })) as Rec,
  });
}
