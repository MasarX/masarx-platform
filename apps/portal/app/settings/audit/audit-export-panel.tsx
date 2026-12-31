"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import {
  createUiClient,
  type AuditExportFormat,
  type AuditExportJob,
} from "@masarx/api";
import { ActionButton, Notice, PageHead, Screen } from "../../_kit";
import { usePortal } from "../../_kit/portal-context";

function download(job: AuditExportJob) {
  if (job.content == null) throw new Error("audit_export_not_ready");
  const mime =
    job.format === "jsonl"
      ? "application/x-ndjson;charset=utf-8"
      : "text/csv;charset=utf-8";
  const url = URL.createObjectURL(new Blob([job.content], { type: mime }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `audit-log-${new Date().toISOString().slice(0, 10)}.${job.format}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function AuditExportPanel() {
  const t = useTranslations("portal.auditExport");
  const { can, organization, scopeType } = usePortal();
  const [format, setFormat] = useState<AuditExportFormat>("csv");
  const [job, setJob] = useState<AuditExportJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!organization || scopeType !== "tenant" || !can("audit_log.read"))
    return (
      <Screen>
        <Notice tone="warning">{t("denied")}</Notice>
      </Screen>
    );

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    setJob(null);
    try {
      let next = await createUiClient().auditExport.create({
        format,
        organizationId: organization.id,
      });
      setJob(next);
      for (
        let attempt = 0;
        attempt < 60 && (next.status === "queued" || next.status === "running");
        attempt += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        next = await createUiClient().auditExport.get({
          id: next.id,
          organizationId: organization.id,
        });
        setJob(next);
      }
      if (next.status !== "ready")
        throw new Error(next.error_code ?? "audit_export_not_ready");
      download(next);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen data-testid="portal-audit-export">
      <PageHead title={t("title")} />
      <p className="mb-4 text-sm text-ui-subtle">{t("description")}</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          <span>{t("format")}</span>
          <select
            value={format}
            onChange={(event) =>
              setFormat(event.target.value as AuditExportFormat)
            }
            disabled={busy}
            className="h-10 rounded border border-ui-border bg-ui-paper px-2"
          >
            <option value="csv">{t("csv")}</option>
            <option value="jsonl">{t("jsonl")}</option>
          </select>
        </label>
        <ActionButton
          kind="main"
          onClick={() => void run()}
          disabled={busy}
          data-testid="portal-audit-export-submit"
        >
          {busy ? t("preparing") : t("export")}
        </ActionButton>
      </div>
      {failed ? (
        <Notice tone="danger" role="alert">
          {t("error")}
        </Notice>
      ) : job ? (
        <p className="mt-4 text-sm" role="status">
          {t("status", {
            status: t(`states.${job.status}`),
            count: job.row_count ?? 0,
          })}
        </p>
      ) : null}
      {job?.manifest?.checksum_sha256 ? (
        <p className="mt-2 break-all font-mono text-xs text-ui-subtle">
          {t("checksum")}: {String(job.manifest.checksum_sha256)}
        </p>
      ) : null}
    </Screen>
  );
}
