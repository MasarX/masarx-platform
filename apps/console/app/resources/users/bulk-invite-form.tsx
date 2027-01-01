"use client";

import { useState, type FormEvent } from "react";
import { Button, Input } from "@masarx/ui/client";
import { useTranslations } from "next-intl";
import { MAX_BYTES, MAX_MIB, MAX_ROWS, requiredColumns, scopeColumns } from "./bulk-invite";

export function BulkTenantUserInviteForm({ endpoint }: { endpoint: string }) {
  const t = useTranslations("ui.tenantUsers");
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [invalid, setInvalid] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || invalid || pending) return;
    const form = event.currentTarget;
    setPending(true);
    setMessage("");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const result = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "text/csv" }, body: file, signal: controller.signal,
        redirect: "error",
      });
      const body = await result.json();
      const count = body?.count;
      if (result.status === 200 && typeof body?.batch_id === "string"
        && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.batch_id)
        && Number.isInteger(count) && count > 0 && count <= MAX_ROWS) {
        form.reset();
        setFile(null);
        setMessage(t("bulkValidated", { count }));
      } else if (result.status === 400 || result.status === 413) {
        setInvalid(true);
        setMessage(body?.code === "invalid_row" && Number.isInteger(body.row)
          ? t("bulkInvalidRow", { row: body.row }) : t("bulkInvalid"));
      } else if (result.status === 401 || result.status === 403) {
        setMessage(t(result.status === 401 ? "authRequired" : "bulkDenied"));
      } else {
        setMessage(t("bulkFailed"));
      }
    } catch {
      setMessage(t("bulkFailed"));
    } finally {
      clearTimeout(timeout);
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="max-w-prose space-y-4" data-testid="tenant-user-bulk-invite">
      <p id="bulk-hint" className="text-sm text-ui-muted">
        {t("bulkHint", { limit: MAX_ROWS, size: MAX_MIB })}
      </p>
      <details className="text-sm">
        <summary className="min-h-6 cursor-pointer text-ui-accent underline underline-offset-4">{t("bulkColumns")}</summary>
        <div className="mt-2 space-y-2 break-words">
          <p>{t("bulkRequired")} <bdi>{requiredColumns.join(", ")}</bdi></p>
          <p>{t("bulkScope")} <bdi>{scopeColumns.join(", ")}</bdi></p>
        </div>
      </details>
      <label className="block space-y-2 text-sm">
        <span>{t("bulkFile")}</span>
        <Input type="file" accept=".csv,text/csv" required disabled={pending} invalid={invalid}
          aria-describedby="bulk-hint bulk-status"
          onChange={(event) => {
            const next = event.target.files?.[0] ?? null;
            const rejected = !!next && (!next.size || next.size > MAX_BYTES);
            setFile(next);
            setInvalid(rejected);
            setMessage(rejected ? t("bulkInvalid") : "");
          }} />
      </label>
      <Button type="submit" disabled={!file || invalid || pending} aria-busy={pending}>
        {pending ? t("working") : t("bulkValidate")}
      </Button>
      <div id="bulk-status" role="status" className="text-sm">{message}</div>
    </form>
  );
}
