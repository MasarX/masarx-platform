"use client";

import * as React from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { resolveColumnLabel } from "../../../../../packages/ui/src/table/columns";
import type { ResourceColumn } from "../../../../../packages/ui/src/resource-page-utils";
import {
  formatMachineValueLabel,
  formatResourceValue,
  isHumanizableMachineValue,
  isUuidValue,
} from "../../../../../packages/ui/src/resource-utils";
import { resolveTrustedExternalDataUrl } from "../../../../../packages/ui/src/url-guard";
import { Chip } from "../../_kit";
import { useFormat, usePortal, type Row, type WorkbenchColumn } from "../../_kit/client";
import { isObjectKey, isStatusKey, nameKind, record, statusTone, text, type NameKind } from "./resource-spec";
import { useNames } from "./use-names";

const RECORD_PAGES: Partial<Record<NameKind, string>> = {
  branch: "branches", user: "users", client: "clients", sender: "senders", zone: "zones", shipment: "shipments",
  route: "routes", transfer: "warehouse_transfers", recipient: "recipients", unit: "handling_units",
};
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg)(?:\?|#|$)/i;

/** Safe links to photos and files held anywhere inside a value. */
export function mediaUrls(value: unknown, depth = 0): string[] {
  if (depth > 4 || value === null || value === undefined) return [];
  if (typeof value === "string") {
    const url = /^https?:/i.test(value) ? resolveTrustedExternalDataUrl(value) : null;
    return url ? [url] : [];
  }
  if (typeof value !== "object") return [];
  return [...new Set(Object.values(value).flatMap((entry) => mediaUrls(entry, depth + 1)))];
}

/** Rows keep one height; the whole text is in the side panel and on the record. */
export function OneLine({ children }: { children: React.ReactNode }) {
  return <span className="block max-w-[15rem] truncate">{children}</span>;
}

/** Words for every registry field: dates, statuses, names behind ids, addresses, yes and no. */
export function useFields() {
  const t = useTranslations("portal.operations");
  const locale = useLocale();
  const format = useFormat();
  const { href, displayTimeZone: timeZone } = usePortal();
  const name = useNames();

  return React.useMemo(() => {
    const word = (value: unknown): string => {
      const key = text(value);
      if (!key) return "";
      if (/^[a-z0-9_]+$/i.test(key) && t.has(`words.${key.toLowerCase()}`)) return t(`words.${key.toLowerCase()}`);
      if (isHumanizableMachineValue(key)) return formatMachineValueLabel(key);
      return /^[a-z]+$/.test(key) ? key.charAt(0).toUpperCase() + key.slice(1) : key;
    };
    // A person who may not open the list of branches or colleagues still sees what kind of thing it is, and can tell two apart.
    const unnamed = (kind: NameKind | null, value: string) =>
      t(`unnamed.${kind && t.has(`unnamed.${kind}`) ? kind : "record"}`, { code: value.slice(-4).toUpperCase() });
    const label = (column: ResourceColumn): string =>
      t.has(`columns.${column.key}`) ? t(`columns.${column.key}`) : resolveColumnLabel(column, locale);

    const words = (column: ResourceColumn, row: Row): string => {
      const { key } = column;
      const value = row[key];
      if (value === null || value === undefined || value === "") return "";
      if (typeof value === "boolean") return t(value ? "yes" : "no");
      if (Array.isArray(value)) {
        return value.every((entry) => typeof entry !== "object") ? value.map((entry) => word(entry) || String(entry)).join(", ") : t("items", { count: value.length });
      }
      if (typeof value === "object") {
        const entry = value as Record<string, unknown>;
        return text(entry.address) || text(entry.raw_input) || [entry.line1, entry.district, entry.city].map(text).filter(Boolean).join(", ") || text(entry.name);
      }
      const kind = nameKind(key, row);
      if (typeof value === "string" && isUuidValue(value)) return (kind && name(kind, value)) || unnamed(kind, value);
      if (/_date$/.test(key) || column.renderType === "date") return format.date(value);
      if (/_at$/.test(key) || column.renderType === "datetime" || column.renderType === "timestamp") return format.dateTime(value);
      if (typeof value === "string" && /^[a-z0-9_]+$/i.test(value) && t.has(`words.${value.toLowerCase()}`)) return word(value);
      const shown = formatResourceValue(value, { renderType: column.renderType, formatOptions: column.formatOptions, locale, fieldKey: key, timeZone });
      if (shown === "-") return "";
      return typeof value === "string" && shown === value && !/(^|_)(code|barcode|number|slug|reference|email|name|notes)$/.test(key) ? word(value) : shown;
    };

    /** `link` is off inside a list, where the row itself is what opens. */
    const show = (column: ResourceColumn, row: Row, link = false): React.ReactNode => {
      const shown = words(column, row);
      const value = row[column.key];
      if (isStatusKey(column.key) && shown) return <Chip tone={statusTone(value)}>{shown}</Chip>;
      if (!link) return shown;
      const urls = mediaUrls(value);
      if (urls.length) {
        return (
          <span className="flex flex-wrap gap-3">
            {urls.map((url, index) => (
              <a key={url} href={url} target="_blank" rel="noreferrer" className="font-medium text-ui-accent underline underline-offset-2">
                {IMAGE.test(url) ? (
                  // eslint-disable-next-line @next/next/no-img-element -- signed links from storage; no optimizer in front of them
                  <img src={url} alt={t("photo", { number: index + 1 })} className="h-24 rounded-lg border border-ui-border object-cover" />
                ) : (
                  t("file", { number: index + 1 })
                )}
              </a>
            ))}
          </span>
        );
      }
      const page = RECORD_PAGES[nameKind(column.key, row) ?? "vehicle"];
      return page && typeof value === "string" && isUuidValue(value) ? (
        <Link href={href(`/resources/${page}?id=${encodeURIComponent(value)}`)} className="font-medium text-ui-accent underline underline-offset-2">
          {shown}
        </Link>
      ) : (
        shown
      );
    };

    const column = (source: ResourceColumn, patch: Partial<WorkbenchColumn<Row>> = {}): WorkbenchColumn<Row> => ({
      key: source.key,
      label: label(source),
      sortable: true,
      mono: /(code|barcode|number|slug|email|phone)$/.test(source.key),
      align: ["number", "currency"].includes(source.renderType ?? "") || /_count$/.test(source.key) ? "end" : undefined,
      value: (row) => words(source, row),
      cell: (row) => <OneLine>{patch.value ? patch.value(row) : show(source, row)}</OneLine>,
      ...patch,
    });

    return { word, label, words, show, column, name, isRaw: (key: string, value: unknown) => typeof value === "object" && value !== null && (isObjectKey(key) || !words({ key }, { [key]: value })), record };
  }, [format, href, locale, name, t, timeZone]);
}

export type Fields = ReturnType<typeof useFields>;
