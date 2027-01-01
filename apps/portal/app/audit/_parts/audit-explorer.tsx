"use client";

import * as React from "react";
import { pendingExport } from "../query";
import { useTranslations } from "next-intl";
import { downloadBlob } from "../../../../../packages/ui/src/file-download";
import { ActionButton, ActionLink, Chip, Notice } from "../../_kit";
import { usePortal } from "../../_kit/portal-context";

type Change = { from?: unknown; to?: unknown; hidden?: boolean };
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
  changes?: Record<string, Change> | null;
  correlation_id?: string | null;
};
export type AuditProps = {
  rows: AuditEvent[];
  filters: Record<string, string>;
  options: {
    categories?: string[];
    actions?: string[];
    resource_types?: string[];
  };
  error: boolean;
  nextHref: string | null;
};
function value(input: unknown) {
  if (input === undefined || input === null) return "—";
  return typeof input === "string" ? input : JSON.stringify(input);
}

export function AuditExplorer(props: AuditProps) {
  const { rows, filters, options, error, nextHref } = props;
  const { href } = usePortal();
  const t = useTranslations("portal.clientAudit");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [failure, setFailure] = React.useState<string | null>(null);
  const [status, setStatus] = React.useState<
    "queued" | "running" | "downloaded" | null
  >(null);
  const controller = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => controller.current?.abort(), []);

  async function download(format: "csv" | "jsonl") {
    const operation = new AbortController();
    controller.current = operation;
    const { signal } = operation;
    const endpoint = href("/api/audit/export");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const request = (url: string, init?: RequestInit) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => operation.abort(), 120_000);
      return fetch(url, { ...init, redirect: "error", signal });
    };
    setBusy(format);
    setFailure(null);
    setStatus(null);
    try {
      let response = await request(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filters, format }),
      });
      let id: string | undefined;
      let delay = 2000;
      while (response.status === 202) {
        const job = pendingExport.parse(await response.json());
        if (id && job.id !== id) throw new Error("audit_job_changed");
        id = job.id;
        setStatus(job.status);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          signal.onabort = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        if (signal.aborted) throw new Error("audit_export_aborted");
        response = await request(`${endpoint}?id=${id}`);
        delay = Math.min(delay * 2, 15000);
      }
      if (response.status === 422) return setFailure(t("narrowFilters"));
      if (response.status === 410) return setFailure(t("expired"));
      if (response.status === 403 || response.status === 404)
        return setFailure(t("deniedExport"));
      if (
        !id ||
        !response.ok ||
        response.headers.get("content-disposition") !==
          `attachment; filename="audit.${format}"`
      )
        return setFailure(t("exportFailed"));
      const blob = await response.blob();
      if (signal.aborted) throw new Error("audit_export_aborted");
      downloadBlob(blob, `audit.${format}`);
      setStatus("downloaded");
    } catch {
      setFailure(t("exportFailed"));
    } finally {
      clearTimeout(timeout);
      setBusy(null);
    }
  }
  const [open, setOpen] = React.useState<string | null>(null);
  const fields = [
    ["q", t("search")],
    ["correlation_id", t("correlation")],
    ["from", t("from")],
    ["to", t("to")],
    ["category", t("category"), options.categories ?? []],
    ["action", t("action"), options.actions ?? []],
    ["resource_type", t("resource"), options.resource_types ?? []],
    ["outcome", t("outcome"), ["success", "failure", "denied"]],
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
        <div className="flex flex-wrap gap-2">
          {(["csv", "jsonl"] as const).map((format) => (
            <ActionButton
              key={format}
              busy={busy === format}
              disabled={!!busy || error}
              onClick={() => download(format)}
            >
              {t(format)}
            </ActionButton>
          ))}
        </div>
      </header>
      <p role="status" className="text-sm text-ui-muted empty:hidden">
        {!failure && status ? t(status) : null}
      </p>
      <form
        className="grid gap-3 rounded-xl border border-ui-border bg-ui-surface p-4 sm:grid-cols-2 lg:grid-cols-4"
        method="get"
      >
        {fields.map(([name, label, choices]) => {
          const control = {
            name,
            defaultValue: filters[name] ?? "",
            className:
              "rounded border border-ui-border bg-ui-paper px-2 py-1.5",
          };
          return (
            <label key={name} className="grid gap-1 text-sm">
              <span>{label}</span>
              {choices ? (
                <select {...control}>
                  <option value="">{t("all")}</option>
                  {choices.map((item) => (
                    <option key={item} value={item}>
                      {name === "outcome" ? t(item) : item}
                    </option>
                  ))}
                </select>
              ) : (
                <input {...control} />
              )}
            </label>
          );
        })}
        <div className="flex items-end">
          <button
            className="rounded bg-ui-ink px-4 py-2 text-sm font-semibold text-ui-paper"
            type="submit"
          >
            {t("apply")}
          </button>
        </div>
      </form>
      {error || failure ? (
        <Notice role="alert" tone="danger">
          {error ? t("loadFailed") : failure}
        </Notice>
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
      {nextHref && !error ? (
        <ActionLink href={href(nextHref)}>{t("next")}</ActionLink>
      ) : null}
    </main>
  );
}
