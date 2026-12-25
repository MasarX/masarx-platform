"use client";

import * as React from "react";
import { useLocale, useTranslations } from "next-intl";
import type { readFields } from "./designer-model";
import type { Item } from "./label-model";

export type LabelField = ReturnType<typeof readFields>[number];

/** Plain names for what a label can show. Names we know are ours; the rest use the server's name in the reader's language. */
export function useLabelWords(fields: LabelField[]) {
  const t = useTranslations("portal.designer");
  const arabic = useLocale().startsWith("ar");
  return React.useMemo(() => {
    const known = new Map(fields.map((field) => [field.path, field]));
    const field = (path: string) => {
      const key = `fields.${path.replaceAll(".", "_")}`;
      if (t.has(key)) return t(key);
      const entry = known.get(path);
      const name = (arabic && entry?.label_ar) || entry?.label;
      if (name) return name;
      const words = path.split(".").pop()!.replace(/[_-]+/g, " ").trim();
      return words.charAt(0).toUpperCase() + words.slice(1);
    };
    const kind = (item: Item) =>
      item.type === "barcode" && /^qr/i.test(item.barcode_type ?? "")
        ? t("kinds.qr")
        : t(`kinds.${item.type}`);
    const item = (entry: Item, items: Item[]) => {
      if (entry.name?.trim()) return entry.name.trim();
      if (entry.type === "line" || entry.type === "rect" || (entry.type === "image" && !entry.asset_ref && !entry.value_path)) {
        const same = items.filter((other) => other.type === entry.type);
        return t("numbered", { name: kind(entry), number: same.indexOf(entry) + 1 });
      }
      const shown = entry.value_path
        ? field(entry.value_path)
        : (entry.type === "image" ? entry.asset_ref : entry.fallback)?.trim();
      if (entry.type === "text") return shown || t("emptyText");
      return shown ? t("kindOf", { kind: kind(entry), name: shown }) : kind(entry);
    };
    const group = (name: string) =>
      t.has(`groups.${name.toLowerCase()}`) ? t(`groups.${name.toLowerCase()}`) : name;
    return { field, kind, item, group };
  }, [arabic, fields, t]);
}
