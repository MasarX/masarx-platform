"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { ActionButton, Chip, Field, fieldClasses } from "../../../_kit";
import { cellValue, checkValue, shipmentField, type FileRow, type Fixes, type Issue } from "./shipment-file";
import { useUploadWords } from "./words";

const STEP = 50;
const INPUTS: Record<string, React.InputHTMLAttributes<HTMLInputElement>> = {
  recipient_phone: { inputMode: "tel", dir: "ltr", className: `${fieldClasses} rtl:text-end` },
  recipient_email: { inputMode: "email", dir: "ltr", className: `${fieldClasses} rtl:text-end` },
  cod_amount: { inputMode: "decimal" },
  box_count: { inputMode: "numeric" },
};

export type Service = { value: string; label: string };

/** Rows that need a correction, each fixed in place. Saving one opens the next. */
export function RowProblems({
  rows,
  problems,
  isFixed,
  numberOf,
  matched,
  fixes,
  services,
  disabled,
  onFix,
}: {
  rows: FileRow[];
  problems: Map<number, Issue[]>;
  isFixed: (row: number) => boolean;
  numberOf: (row: number) => number;
  matched: Record<string, string>;
  fixes: Fixes;
  services: Service[];
  disabled: boolean;
  onFix: (row: number, values: Record<string, string>) => void;
}) {
  const t = useTranslations("portal.import");
  const words = useUploadWords();
  const [open, setOpen] = React.useState<number | null>(null);
  const [limit, setLimit] = React.useState(STEP);
  const all = [...problems];
  const canFix = (issues: Issue[]) => issues.length > 0 && issues.every((issue) => issue.field);

  return (
    <>
      <ul className="divide-y divide-ui-border border-y border-ui-border" data-testid="portal-resource-import-problems">
        {all.slice(0, limit).map(([row, issues]) => {
          const who = cellValue(rows[row - 1], fixes[row], matched, "recipient_name") || cellValue(rows[row - 1], fixes[row], matched, "reference");
          const label = t("rows.row", { row: numberOf(row) });
          return (
            <li key={row} className="py-2.5">
              <div className="flex items-center gap-3">
                <span className="w-16 shrink-0 text-ui-subtle">{label}</span>
                <div className="min-w-0 flex-1">
                  {issues.map((issue) => {
                    const value = issue.field ? cellValue(rows[row - 1], undefined, matched, issue.field) : "";
                    return (
                      <p key={`${issue.code}-${issue.field}`} className="break-words">
                        {words.problem(issue.code)}
                        {value ? (
                          <>
                            {": "}
                            <bdi>{value.slice(0, 80)}</bdi>
                          </>
                        ) : null}
                      </p>
                    );
                  })}
                  {who ? (
                    <p className="truncate text-[13px] text-ui-subtle">
                      <bdi>{who}</bdi>
                    </p>
                  ) : null}
                </div>
                {isFixed(row) ? <Chip tone="success">{t("rows.fixed")}</Chip> : null}
                {canFix(issues) ? (
                  <ActionButton
                    size="sm"
                    disabled={disabled}
                    aria-expanded={open === row}
                    aria-label={t("rows.fixRow", { row: numberOf(row) })}
                    onClick={() => setOpen(open === row ? null : row)}
                    data-testid={`portal-resource-import-fix-${row}`}
                  >
                    {t("rows.fix")}
                  </ActionButton>
                ) : null}
              </div>
              {open === row ? (
                <FixForm
                  key={row}
                  name={label}
                  fields={[...new Set(issues.map((issue) => issue.field as string))]}
                  issues={issues}
                  value={(key) => cellValue(rows[row - 1], fixes[row], matched, key)}
                  services={services}
                  onCancel={() => setOpen(null)}
                  onSave={(values) => {
                    onFix(row, values);
                    const after = all.filter(([other, list]) => other !== row && !isFixed(other) && canFix(list));
                    setOpen((after.find(([other]) => other > row) ?? after[0])?.[0] ?? null);
                  }}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      {all.length > limit ? (
        <ActionButton className="self-start" size="sm" onClick={() => setLimit(limit + STEP)}>
          {t("rows.showMore", { count: Math.min(STEP, all.length - limit) })}
        </ActionButton>
      ) : null}
    </>
  );
}

function FixForm({ name, fields, issues, value, services, onSave, onCancel }: { name: string; fields: string[]; issues: Issue[]; value: (key: string) => string; services: Service[]; onSave: (values: Record<string, string>) => void; onCancel: () => void }) {
  const t = useTranslations("portal.import");
  const words = useUploadWords();
  const id = React.useId();
  const [draft, setDraft] = React.useState(() => Object.fromEntries(fields.map((key) => [key, value(key)])));
  const [tried, setTried] = React.useState(false);
  const form = React.useRef<HTMLFormElement>(null);
  const serviceNames = services.flatMap((service) => [service.value, service.label]);

  React.useEffect(() => {
    form.current?.querySelector<HTMLElement>("input, select")?.focus();
  }, []);

  const wrong = (key: string): string | null => {
    const now = (draft[key] ?? "").trim();
    // A value only the server can judge must at least change.
    return checkValue(key, now, serviceNames) ?? (now === value(key) ? issues.find((issue) => issue.field === key)?.code ?? null : null);
  };

  return (
    <form
      ref={form}
      aria-label={name}
      className="mt-3 flex flex-col gap-3 rounded-xl bg-ui-highlight p-3"
      onSubmit={(event) => {
        event.preventDefault();
        setTried(true);
        if (fields.some(wrong)) return;
        onSave(Object.fromEntries(fields.map((key) => [key, (draft[key] ?? "").trim()])));
      }}
    >
      <div className="grid gap-3 md:grid-cols-2">
        {fields.map((key) => {
          const code = tried ? wrong(key) : null;
          const set = (next: string) => setDraft((current) => ({ ...current, [key]: next }));
          return (
            <Field key={key} label={t(`fields.${key}`)} htmlFor={`${id}-${key}`} error={code ? words.problem(code) : undefined} hint={t.has(`hints.${key}`) ? t(`hints.${key}`) : undefined}>
              {key === "service_type" && services.length ? (
                <select className={fieldClasses} value={services.some((service) => service.value === draft[key]) ? draft[key] : ""} onChange={(event) => set(event.target.value)}>
                  <option value="">{t("rows.usual")}</option>
                  {services.map((service) => (
                    <option key={service.value} value={service.value}>
                      {service.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input className={fieldClasses} autoComplete="off" value={draft[key] ?? ""} onChange={(event) => set(event.target.value)} required={shipmentField(key).required} {...INPUTS[key]} />
              )}
            </Field>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-2">
        <ActionButton type="submit" size="sm">
          {t("rows.save")}
        </ActionButton>
        <ActionButton size="sm" kind="quiet" onClick={onCancel}>
          {t("rows.close")}
        </ActionButton>
      </div>
    </form>
  );
}
