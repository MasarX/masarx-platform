"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { ActionButton, Chip, Field, fieldClasses } from "../../../_kit";
import type { Issue } from "./shipment-file";
import { useUploadWords } from "./words";

const STEP = 50;

export type Choice = { value: string; label: string };

/** How one table's fields are named, read, checked and typed. */
export type FieldKit = {
  label: (field: string) => string;
  hint?: (field: string) => string | undefined;
  /** What the file says, or the correction when `now`. */
  value: (row: number, field: string, now?: boolean) => string;
  /** A second line to recognise the row by. */
  who: (row: number) => string;
  check: (field: string, value: string) => string | null;
  required?: (field: string) => boolean;
  choices?: (field: string) => Choice[] | null;
  input?: (field: string) => React.InputHTMLAttributes<HTMLInputElement>;
  /** A control of its own, for a value that is another record. */
  control?: (
    field: string,
    props: { id: string; value: string; onChange: (value: string) => void },
  ) => React.ReactElement<Record<string, unknown>> | null;
};

/** Rows that need a correction, each fixed in place. Saving one opens the next. */
export function RowProblems({
  problems,
  isFixed,
  numberOf,
  kit,
  disabled,
  onFix,
}: {
  problems: Map<number, Issue[]>;
  isFixed: (row: number) => boolean;
  numberOf: (row: number) => number;
  kit: FieldKit;
  disabled: boolean;
  onFix: (row: number, values: Record<string, string>) => void;
}) {
  const t = useTranslations("portal.import");
  const words = useUploadWords();
  const [open, setOpen] = React.useState<number | null>(null);
  const [limit, setLimit] = React.useState(STEP);
  const all = [...problems];
  const canFix = (issues: Issue[]) =>
    issues.length > 0 && issues.every((issue) => issue.field);

  return (
    <>
      <ul
        className="divide-y divide-ui-border border-y border-ui-border"
        data-testid="portal-resource-import-problems"
      >
        {all.slice(0, limit).map(([row, issues]) => {
          const label = t("rows.row", { row: numberOf(row) });
          const who = kit.who(row);
          return (
            <li key={row} className="py-2.5">
              <div className="flex items-center gap-3">
                <span className="w-16 shrink-0 text-ui-subtle">{label}</span>
                <div className="min-w-0 flex-1">
                  {issues.map((issue) => (
                    <ProblemText
                      key={`${issue.code}-${issue.field}`}
                      issue={issue}
                      kit={kit}
                      value={issue.field ? kit.value(row, issue.field) : ""}
                      words={words.problem}
                    />
                  ))}
                  {who ? (
                    <p className="truncate text-[13px] text-ui-subtle">
                      <bdi>{who}</bdi>
                    </p>
                  ) : null}
                </div>
                {isFixed(row) ? (
                  <Chip tone="success">{t("rows.fixed")}</Chip>
                ) : null}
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
                  fields={[
                    ...new Set(issues.map((issue) => issue.field as string)),
                  ]}
                  issues={issues}
                  value={(field) => kit.value(row, field, true)}
                  kit={kit}
                  onCancel={() => setOpen(null)}
                  onSave={(values) => {
                    onFix(row, values);
                    const after = all.filter(
                      ([other, list]) =>
                        other !== row && !isFixed(other) && canFix(list),
                    );
                    setOpen(
                      (after.find(([other]) => other > row) ?? after[0])?.[0] ??
                        null,
                    );
                  }}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      {all.length > limit ? (
        <ActionButton
          className="self-start"
          size="sm"
          onClick={() => setLimit(limit + STEP)}
        >
          {t("rows.showMore", { count: Math.min(STEP, all.length - limit) })}
        </ActionButton>
      ) : null}
    </>
  );
}

/** Problems that already name their field are shown alone; others say which field first. */
function ProblemText({
  issue,
  value,
  kit,
  words,
}: {
  issue: Issue;
  value: string;
  kit: FieldKit;
  words: (code: string, fallback?: string | null) => string;
}) {
  const t = useTranslations("portal.import");
  const generic = issue.field && t.has(`problems.any.${issue.code}`);
  return (
    <p className="break-words">
      {generic
        ? t(`problems.any.${issue.code}`, {
            field: kit.label(issue.field as string),
          })
        : words(issue.code, issue.message)}
      {value ? (
        <>
          {": "}
          <bdi>{value.slice(0, 80)}</bdi>
        </>
      ) : null}
    </p>
  );
}

function FixForm({
  name,
  fields,
  issues,
  value,
  kit,
  onSave,
  onCancel,
}: {
  name: string;
  fields: string[];
  issues: Issue[];
  value: (field: string) => string;
  kit: FieldKit;
  onSave: (values: Record<string, string>) => void;
  onCancel: () => void;
}) {
  const t = useTranslations("portal.import");
  const words = useUploadWords();
  const id = React.useId();
  const [draft, setDraft] = React.useState(() =>
    Object.fromEntries(fields.map((field) => [field, value(field)])),
  );
  const [tried, setTried] = React.useState(false);
  const form = React.useRef<HTMLFormElement>(null);

  React.useEffect(() => {
    form.current?.querySelector<HTMLElement>("input, select")?.focus();
  }, []);

  const wrong = (field: string): string | null => {
    const now = (draft[field] ?? "").trim();
    // A value only the server can judge must at least change.
    return (
      kit.check(field, now) ??
      (now === value(field)
        ? (issues.find((issue) => issue.field === field)?.code ?? null)
        : null)
    );
  };
  const say = (field: string, code: string) =>
    t.has(`problems.any.${code}`)
      ? t(`problems.any.${code}`, { field: kit.label(field) })
      : words.problem(
          code,
          issues.find((issue) => issue.code === code)?.message,
        );

  return (
    <form
      ref={form}
      noValidate
      aria-label={name}
      className="mt-3 flex flex-col gap-3 rounded-xl bg-ui-highlight p-3"
      onSubmit={(event) => {
        event.preventDefault();
        setTried(true);
        if (fields.some(wrong)) return;
        onSave(
          Object.fromEntries(
            fields.map((field) => [field, (draft[field] ?? "").trim()]),
          ),
        );
      }}
    >
      <div className="grid gap-3 md:grid-cols-2">
        {fields.map((field, index) => {
          const code = tried ? wrong(field) : null;
          const set = (next: string) =>
            setDraft((current) => ({ ...current, [field]: next }));
          const inputId = `${id}-${index}`;
          const choices = kit.choices?.(field) ?? null;
          const own = kit.control?.(field, {
            id: inputId,
            value: draft[field] ?? "",
            onChange: set,
          });
          return (
            <Field
              key={field}
              label={kit.label(field)}
              htmlFor={inputId}
              error={code ? say(field, code) : undefined}
              hint={kit.hint?.(field)}
            >
              {own ??
                (choices ? (
                  <select
                    className={fieldClasses}
                    value={
                      choices.some((choice) => choice.value === draft[field])
                        ? draft[field]
                        : ""
                    }
                    onChange={(event) => set(event.target.value)}
                  >
                    <option value="">{t("rows.usual")}</option>
                    {choices.map((choice) => (
                      <option key={choice.value} value={choice.value}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className={fieldClasses}
                    autoComplete="off"
                    value={draft[field] ?? ""}
                    onChange={(event) => set(event.target.value)}
                    aria-required={kit.required?.(field) || undefined}
                    {...kit.input?.(field)}
                  />
                ))}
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
