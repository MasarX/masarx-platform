"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { Combobox } from "@masarx/ui/client";
import { buildListFilters } from "../../../../_kit/workbench-state";

type Owner = { id: string; name: string };

/** Finds one active sender or client by name, however many there are. */
export function OwnerPicker({
  resource,
  id,
  label,
  placeholder,
  value,
  onChange,
  onlyOne,
  error,
  disabled,
  testId,
}: {
  resource: "senders" | "clients";
  id: string;
  label: string;
  placeholder: string;
  value: Owner;
  onChange: (owner: Owner) => void;
  /** Called when there is just one to choose from. */
  onlyOne?: (owner: Owner) => void;
  error?: React.ReactNode;
  disabled?: boolean;
  testId: string;
}) {
  const t = useTranslations("portal.create");
  const [rows, setRows] = React.useState<Owner[]>([]);
  const [state, setState] = React.useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [query, setQuery] = React.useState("");
  const [attempt, setAttempt] = React.useState(0);
  const latest = React.useRef(onlyOne);
  latest.current = onlyOne;

  React.useEffect(() => {
    let current = true;
    setState("loading");
    const timer = window.setTimeout(
      async () => {
        try {
          const filters = buildListFilters({
            base: { status: "active" },
            picked: {},
            q: query,
            searchKeys: ["name"],
          });
          const list = await createUiClient().listResource(
            resource,
            filters,
            50,
            0,
            { key: "name", direction: "asc" },
          );
          if (!current) return;
          const owners = list.items
            .map((row) => ({
              id: String(row.id ?? ""),
              name: String(row.name ?? ""),
            }))
            .filter((row) => row.id);
          setRows(owners);
          setState("ready");
          if (!query && owners.length === 1) latest.current?.(owners[0]!);
        } catch {
          if (current) setState("failed");
        }
      },
      query ? 250 : 0,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [resource, query, attempt]);

  const options =
    value.id && !rows.some((row) => row.id === value.id)
      ? [value, ...rows]
      : rows;
  const failed = state === "failed";

  return (
    <div className="flex min-w-0 flex-col gap-1.5" id={id} data-testid={testId}>
      <span id={`${id}-label`} className="font-medium">
        {label}
      </span>
      <Combobox
        mode="single"
        aria-label={undefined}
        aria-labelledby={`${id}-label`}
        aria-describedby={error || failed ? `${id}-note` : undefined}
        aria-invalid={Boolean(error)}
        options={
          failed
            ? []
            : options.map((row) => ({ value: row.id, label: row.name }))
        }
        value={value.id}
        onChange={(next) =>
          onChange(
            options.find((row) => row.id === next) ?? { id: "", name: "" },
          )
        }
        onSearch={setQuery}
        loading={state === "loading" && !rows.length}
        emptyMessage={failed ? t("choose.failed") : t("choose.none")}
        placeholder={placeholder}
        disabled={disabled}
      />
      {error || failed ? (
        <p
          id={`${id}-note`}
          role="alert"
          className="text-[13px] text-ui-danger"
        >
          {error ?? t("choose.failed")}{" "}
          {failed ? (
            <button
              type="button"
              className="min-h-[24px] font-semibold underline"
              onClick={() => setAttempt((count) => count + 1)}
            >
              {t("retry")}
            </button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
