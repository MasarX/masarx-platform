"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@masarx/ui/client";
import { useTranslations } from "next-intl";

export function BulkTenantUserInviteForm({ endpoint }: { endpoint: string }) {
  const t = useTranslations("ui.tenantUsers");
  const [file, setFile] = useState<File | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || pending) return;
    setPending(true);
    setMessage("");
    try {
      const result = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "text/csv" },
        body: file,
      });
      const body = (await result.json()) as {
        ok?: boolean;
        code?: string;
        result?: { count?: number };
      };
      setMessage(
        result.ok && body.ok
          ? t("bulkSent", { count: body.result?.count ?? 0 })
          : t("bulkFailed"),
      );
    } catch {
      setMessage(t("bulkFailed"));
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      className="space-y-4"
      data-testid="tenant-user-bulk-invite"
    >
      <p className="max-w-prose text-sm text-ui-muted">{t("bulkHint")}</p>
      <label className="block space-y-2 text-sm">
        <span>{t("bulkFile")}</span>
        <input
          type="file"
          accept=".csv,text/csv"
          required
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
        />
      </label>
      <Button type="submit" disabled={!file || pending} aria-busy={pending}>
        {pending ? t("working") : t("bulkInvite")}
      </Button>
      <div role="status" aria-live="polite" className="text-sm">
        {message}
      </div>
    </form>
  );
}
