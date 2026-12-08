import { getPublicConfig } from "@masarx/config";
import { cn } from "../utils";
import { formatResourceValue, inferFieldRenderType } from "../resource-utils";
import { resolveTagColor } from "../tag-colors";
import { resolveStatusIcon } from "../status-icon";
import type { ResourceColumn } from "./columns";

type CellSelectTagProps = {
  value: string;
  fieldKey?: string | null;
  formatOptions?: Record<string, unknown> | null;
};

export function CellSelectTag({
  value,
  fieldKey,
  formatOptions,
}: CellSelectTagProps) {
  if (!value) return null;
  const color = resolveTagColor(value);
  const statusIcon = resolveStatusIcon(value);
  let activeLocale = "en";
  try {
    activeLocale = getPublicConfig().locale || "en";
  } catch {
    activeLocale = "en";
  }
  const isArabic = activeLocale.toLowerCase().startsWith("ar");
  const label = isArabic
    ? formatResourceValue(value, {
        fieldKey,
        formatOptions: formatOptions ?? null,
        locale: activeLocale,
      })
    : formatOptions?.lookup_labels || formatOptions?.lookupLabels
      ? formatResourceValue(value, {
          renderType: "lookup",
          fieldKey,
          formatOptions,
          locale: activeLocale,
        })
      : value === "return_to_origin"
        ? "Return To Origin"
        : value;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium leading-tight",
        color.bg,
        color.text
      )}
    >
      {statusIcon ? <span className="shrink-0 [&>svg]:h-2.5 [&>svg]:w-2.5" aria-hidden>{statusIcon.icon}</span> : null}
      {label}
    </span>
  );
}

export function CellMultiSelect({
  values,
  fieldKey,
  formatOptions,
}: {
  values: string[];
  fieldKey?: string | null;
  formatOptions?: Record<string, unknown> | null;
}) {
  if (!values.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {values.map((v) => (
        <CellSelectTag
          key={v}
          value={v}
          fieldKey={fieldKey}
          formatOptions={formatOptions}
        />
      ))}
    </div>
  );
}

export function CellBooleanDisplay({ value }: { value: boolean }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 20 20"
      className={cn("h-4 w-4", value ? "text-ui-accent" : "text-ui-muted")}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="3" width="14" height="14" rx="2" />
      {value ? <path d="M6.5 10l2.5 2.5 5-5" /> : null}
    </svg>
  );
}

export function resolveRenderType(column: ResourceColumn): string {
  const raw = String(
    column.renderType ?? column.editType ?? inferFieldRenderType(column.key) ?? ""
  ).toLowerCase();
  if (raw.includes("bool")) return "boolean";
  if (raw.includes("select") || raw.includes("enum") || raw.includes("badge")) return "select";
  if (raw === "id" || raw.includes("uuid")) return "id";
  if (raw.includes("date") && raw.includes("time")) return "datetime";
  if (raw.includes("date")) return "date";
  if (
    raw.includes("number") ||
    raw.includes("int") ||
    raw.includes("float") ||
    raw.includes("currency") ||
    raw.includes("decimal")
  )
    return "number";
  return "text";
}
