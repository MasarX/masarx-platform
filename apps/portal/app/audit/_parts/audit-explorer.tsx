"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { ActionLink, Chip } from "../../_kit";

export type AuditEvent = {
  id: string;
  created_at: string;
  category: string;
  action: string;
  outcome: string;
  actor_type?: string;
  actor_name?: string | null;
  source_app?: string | null;
  resource_type: string;
  resource_id?: string | null;
  resource_label?: string | null;
  reason?: string | null;
  changes?: Record<
    string,
    { from?: unknown; to?: unknown; hidden?: boolean }
  > | null;
  correlation_id?: string | null;
};
type Props = {
  rows: AuditEvent[];
  filters: Record<string, string>;
  options: {
    categories?: string[];
    actions?: string[];
    resource_types?: string[];
  };
  error: string | null;
};
const value = (input: unknown) =>
  input === undefined || input === null
    ? "—"
    : typeof input === "string"
      ? input
      : JSON.stringify(input);
const csvParam = (filters: Record<string, string>, format: "csv" | "jsonl") => {
  const query = new URLSearchParams({ format });
  Object.entries(filters).forEach(([key, item]) => query.set(key, item));
  return `/api/audit/export?${query.toString()}`;
};

export function AuditExplorer({ rows, filters, options, error }: Props) {
  const t = useTranslations("portal.clientAudit");
  const [open, setOpen] = React.useState<string | null>(null);
  const fields = [
    ["q", t("search")],
    ["correlation_id", t("correlation")],
    ["from", t("from")],
    ["to", t("to")],
  ] as const;
  return (
    <main
      className="mx-auto w-full max-w-7xl space-y-5"
      data-testid="portal-audit-explorer"
    >
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-ui-muted">
            {t("eyebrow")}
          </p>
          <h1 className="text-2xl font-semibold">{t("title")}</h1>
        </div>
        <div className="flex gap-2">
          <ActionLink
            href={csvParam(filters, "csv")}
            kind="line"
            download="audit.csv"
          >
            {t("csv")}
          </ActionLink>
          <ActionLink
            href={csvParam(filters, "jsonl")}
            kind="line"
            download="audit.jsonl"
          >
            {t("jsonl")}
          </ActionLink>
        </div>
      </header>
      <form
        className="grid gap-3 rounded-xl border border-ui-border bg-ui-surface p-4 sm:grid-cols-2 lg:grid-cols-4"
        method="get"
      >
        {fields.map(([key, label]) => (
          <label key={key} className="grid gap-1 text-sm">
            <span>{label}</span>
            <input
              name={key}
              defaultValue={filters[key] ?? ""}
              className="rounded border border-ui-border bg-ui-paper px-2 py-1.5"
            />
          </label>
        ))}
        <label className="grid gap-1 text-sm">
          <span>{t("category")}</span>
          <select
            name="category"
            defaultValue={filters.category ?? ""}
            className="rounded border border-ui-border bg-ui-paper px-2 py-1.5"
          >
            <option value="">{t("all")}</option>
            {(options.categories ?? []).map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span>{t("action")}</span>
          <select
            name="action"
            defaultValue={filters.action ?? ""}
            className="rounded border border-ui-border bg-ui-paper px-2 py-1.5"
          >
            <option value="">{t("all")}</option>
            {(options.actions ?? []).map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span>{t("resource")}</span>
          <select
            name="resource_type"
            defaultValue={filters.resource_type ?? ""}
            className="rounded border border-ui-border bg-ui-paper px-2 py-1.5"
          >
            <option value="">{t("all")}</option>
            {(options.resource_types ?? []).map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          <span>{t("outcome")}</span>
          <select
            name="outcome"
            defaultValue={filters.outcome ?? ""}
            className="rounded border border-ui-border bg-ui-paper px-2 py-1.5"
          >
            <option value="">{t("all")}</option>
            <option value="success">{t("success")}</option>
            <option value="failure">{t("failure")}</option>
            <option value="denied">{t("denied")}</option>
          </select>
        </label>
        <div className="flex items-end">
          <button
            className="rounded bg-ui-ink px-4 py-2 text-sm font-semibold text-ui-paper"
            type="submit"
          >
            {t("apply")}
          </button>
        </div>
      </form>
      {error ? (
        <p
          role="alert"
          className="rounded border border-ui-danger/40 bg-ui-danger/10 p-3 text-sm"
        >
          {error}
        </p>
      ) : null}
      <div className="overflow-x-auto rounded-xl border border-ui-border bg-ui-surface">
        <table className="w-full min-w-[780px] text-start text-sm">
          <caption className="sr-only">{t("title")}</caption>
          <thead>
            <tr className="border-b border-ui-border text-ui-muted">
              <th className="p-3">{t("time")}</th>
              <th className="p-3">{t("event")}</th>
              <th className="p-3">{t("resource")}</th>
              <th className="p-3">{t("actor")}</th>
              <th className="p-3">{t("result")}</th>
              <th className="p-3">{t("details")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const expanded = open === row.id;
              return (
                <React.Fragment key={row.id}>
                  <tr className="border-b border-ui-border/70 align-top">
                    <td className="whitespace-nowrap p-3 text-ui-muted">
                      {new Date(row.created_at).toLocaleString()}
                    </td>
                    <td className="p-3">
                      <div className="font-medium">{row.action}</div>
                      <div className="text-xs text-ui-muted">
                        {row.source_app ?? row.category}
                      </div>
                    </td>
                    <td className="p-3">
                      <div>{row.resource_label ?? row.resource_type}</div>
                      <code className="text-xs text-ui-muted">
                        <bdi>{row.resource_id ?? ""}</bdi>
                      </code>
                    </td>
                    <td className="p-3">
                      {row.actor_name ?? row.actor_type ?? "—"}
                    </td>
                    <td className="p-3">
                      <Chip
                        tone={
                          row.outcome === "success"
                            ? "success"
                            : row.outcome === "denied"
                              ? "danger"
                              : "warning"
                        }
                      >
                        {row.outcome}
                      </Chip>
                    </td>
                    <td className="p-3">
                      <button
                        type="button"
                        className="font-semibold underline"
                        onClick={() => setOpen(expanded ? null : row.id)}
                      >
                        {expanded ? t("hide") : t("show")}
                      </button>
                      {row.correlation_id ? (
                        <a
                          className="ms-3 text-xs underline"
                          href={`?correlation_id=${encodeURIComponent(row.correlation_id)}`}
                        >
                          {t("sameCorrelation")}
                        </a>
                      ) : null}
                    </td>
                  </tr>
                  {expanded ? (
                    <tr className="border-b border-ui-border bg-ui-paper">
                      <td colSpan={6} className="p-4">
                        <div className="grid gap-3 md:grid-cols-2">
                          <div>
                            <h3 className="mb-2 font-semibold">
                              {t("changes")}
                            </h3>
                            {row.changes && Object.keys(row.changes).length ? (
                              <dl className="space-y-1">
                                {Object.entries(row.changes).map(
                                  ([field, change]) => (
                                    <div
                                      key={field}
                                      className="grid grid-cols-[8rem_1fr] gap-2 text-sm"
                                    >
                                      <dt className="font-medium">
                                        <bdi>{field}</bdi>
                                      </dt>
                                      <dd>
                                        {change.hidden ? (
                                          t("redacted")
                                        ) : (
                                          <>
                                            <code>{value(change.from)}</code>
                                            <span className="mx-2">→</span>
                                            <code>{value(change.to)}</code>
                                          </>
                                        )}
                                      </dd>
                                    </div>
                                  ),
                                )}
                              </dl>
                            ) : (
                              <p className="text-ui-muted">{t("noChanges")}</p>
                            )}
                          </div>
                          <div>
                            <h3 className="mb-2 font-semibold">
                              {t("context")}
                            </h3>
                            <p>{row.reason ?? t("noReason")}</p>
                            {row.correlation_id ? (
                              <p className="mt-2 text-xs text-ui-muted">
                                {t("correlation")}:{" "}
                                <bdi>{row.correlation_id}</bdi>
                              </p>
                            ) : null}
                          </div>
                        </div>
                      </td>
                    </tr>
                  ) : null}
                </React.Fragment>
              );
            })}
            {!rows.length && !error ? (
              <tr>
                <td colSpan={6} className="p-8 text-center text-ui-muted">
                  {t("empty")}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </main>
  );
}
