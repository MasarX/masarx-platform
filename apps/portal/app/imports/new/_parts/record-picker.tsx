"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { Combobox } from "@masarx/ui/client";
import {
  createUiClient,
  resolveImportReference,
  type UiReadColumn,
  type UiReadResource,
} from "@masarx/api";
import { isAccessRefusalUiError } from "../../../../../../packages/ui/src/utils";
import { ActionButton } from "../../../_kit";
import { buildListFilters } from "../../../_kit/workbench-state";

const LIMIT = 50;
const text = (value: unknown) => String(value ?? "").trim();

/** Picks one record of another table by name. Its id is what the file import stores. */
export function RecordPicker({
  column,
  target,
  filters,
  value,
  label,
  disabled,
  onChange,
  testId,
}: {
  column: UiReadColumn;
  target: UiReadResource;
  filters: Record<string, string>;
  value: string;
  label: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  testId?: string;
}) {
  const t = useTranslations("portal.import");
  const ui = React.useMemo(() => createUiClient(), []);
  const reference = resolveImportReference(column);
  const [query, setQuery] = React.useState("");
  const [q, setQ] = React.useState("");
  React.useEffect(() => {
    const timer = window.setTimeout(() => setQ(query.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  const idKey = reference?.id_column || target.id_column?.trim() || "id";
  const shown = [
    ...new Set(
      [...(reference?.display_columns ?? []), reference?.label_column ?? ""]
        .map(text)
        .filter(Boolean),
    ),
  ];
  const searchKeys = (target.filters ?? []).flatMap((filter) =>
    filter?.key && filter.op === "ilike" && shown.includes(filter.key)
      ? [filter.key]
      : [],
  );
  const sortKey = shown[0] ?? idKey;
  const list = useQuery({
    queryKey: ["portal-import-choices", target.key, filters, q],
    enabled: !disabled,
    queryFn: () =>
      ui.listResource(
        target.key,
        buildListFilters({ base: filters, picked: {}, q, searchKeys }),
        LIMIT,
        0,
        { key: sortKey, direction: "asc" },
      ),
  });
  const nameOf = (item: Record<string, unknown>) =>
    shown
      .map((key) => text(item[key]))
      .filter(Boolean)
      .slice(0, 2)
      .join(" · ") || text(item[idKey]);
  const items = ((list.data?.items ?? []) as Record<string, unknown>[])
    .map((item) => ({ value: text(item[idKey]), label: nameOf(item) }))
    .filter((item) => item.value);
  const known = items.some((item) => item.value === value);
  // A choice outside the first page still shows by name.
  const chosen = useQuery({
    queryKey: ["portal-import-choice", target.key, value],
    enabled: Boolean(value) && !known && !list.isPending,
    queryFn: () => ui.listResource(target.key, { [idKey]: value }, 1, 0),
  });
  const row = (chosen.data?.items?.[0] ?? null) as Record<
    string,
    unknown
  > | null;
  const options =
    value && !known
      ? [{ value, label: row ? nameOf(row) : value }, ...items]
      : items;
  const refused = list.isError && isAccessRefusalUiError(list.error);

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid={testId}>
      <Combobox
        mode="single"
        aria-label={label}
        options={options}
        value={value}
        onChange={(next) => onChange(String(next ?? ""))}
        onSearch={searchKeys.length ? setQuery : undefined}
        loading={list.isFetching}
        disabled={disabled || refused}
        placeholder={t("choices.pick")}
        emptyMessage={t("choices.none")}
      />
      {refused ? (
        <p className="text-[13px] text-ui-subtle">{t("choices.refused")}</p>
      ) : list.isError ? (
        <p
          role="alert"
          className="flex flex-wrap items-center gap-2 text-[13px] text-ui-danger"
        >
          {t("choices.failed")}
          <ActionButton
            size="sm"
            icon="refresh"
            onClick={() => void list.refetch()}
          >
            {t("retry")}
          </ActionButton>
        </p>
      ) : null}
    </div>
  );
}
