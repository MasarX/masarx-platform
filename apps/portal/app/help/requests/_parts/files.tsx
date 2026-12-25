"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import type { createUiClient } from "@masarx/api";
import { formatUiError } from "@masarx/ui/client";
import { safeDownloadUrls } from "../../../../../../packages/ui/src/url-guard";
import { ActionButton, Field, fieldClasses } from "../../../_kit";
import { usePortal } from "../../../_kit/client";

type Ui = ReturnType<typeof createUiClient>;

/** What the server allows: the storage bucket holds the same types and size. */
const TYPES = ["image/jpeg", "image/png", "application/pdf"];
const MAX_BYTES = 10 * 1024 * 1024;

export interface RequestFile {
  message_id: string;
  file_name: string;
}

export async function readFiles(
  ui: Ui,
  caseId: string,
): Promise<RequestFile[]> {
  const files = await ui.rpc<RequestFile[] | null>("support_case_files_v1", {
    p_support_case_id: caseId,
  });
  return Array.isArray(files) ? files : [];
}

/** The words for a refusal, or `fallback` when the server gave no reason a person can act on. */
export function useFileError() {
  const t = useTranslations("portal.requests.files.errors");
  return (cause: unknown, fallback: string) => {
    const code = cause instanceof Error ? cause.message : "";
    return /^[a-z_]+$/.test(code) && t.has(code)
      ? t(code)
      : formatUiError(cause, fallback);
  };
}

/** One file from the device, checked for type and size before it is sent. */
export function FileField({
  id,
  file,
  onPick,
  disabled,
}: {
  id: string;
  file: File | null;
  onPick: (file: File | null) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("portal.requests.files");
  const [error, setError] = React.useState<string | null>(null);
  const input = React.useRef<HTMLInputElement>(null);
  // The browser keeps the name of the last file, so it is cleared once that file was sent or refused.
  React.useEffect(() => {
    if (!file && input.current) input.current.value = "";
  }, [file]);
  const pick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const next = event.target.files?.[0] ?? null;
    const refusal = !next
      ? null
      : !TYPES.includes(next.type)
        ? "support_file_type_not_allowed"
        : next.size > MAX_BYTES || !next.size
          ? "support_file_too_large"
          : null;
    setError(refusal ? t(`errors.${refusal}`) : null);
    if (refusal) event.target.value = "";
    onPick(refusal ? null : next);
  };
  return (
    <Field
      htmlFor={id}
      label={t("label")}
      optional={t("optional")}
      hint={t("hint")}
      error={error ?? undefined}
    >
      <input
        ref={input}
        type="file"
        accept={TYPES.join(",")}
        disabled={disabled}
        onChange={pick}
        className={`${fieldClasses} py-2`}
      />
    </Field>
  );
}

/** Opens a file in a new tab. The tab opens on the click itself so browsers do not block it. */
export function OpenFile({ file }: { file: RequestFile }) {
  const t = useTranslations("portal.requests.files");
  const { basePath } = usePortal();
  const [state, setState] = React.useState<"idle" | "busy" | "failed">("idle");
  const open = async () => {
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    setState("busy");
    try {
      const query = new URLSearchParams({
        resource: "support_case_file",
        ids: file.message_id,
      });
      const response = await fetch(
        `${basePath}/api/resource-download?${query}`,
        { headers: { accept: "application/json" }, credentials: "include" },
      );
      const answer = (await response.json().catch(() => null)) as {
        urls?: string[];
      } | null;
      const [url] = safeDownloadUrls(answer?.urls ?? []);
      if (!url) throw new Error("file_unavailable");
      if (tab) tab.location.replace(url);
      else window.location.assign(url);
      setState("idle");
    } catch {
      tab?.close();
      setState("failed");
    }
  };
  return (
    <div className="mt-1.5">
      <ActionButton
        size="sm"
        busy={state === "busy"}
        onClick={() => void open()}
        aria-label={t("open", { name: file.file_name })}
        className="max-w-full"
      >
        <bdi className="min-w-0 truncate">{file.file_name}</bdi>
      </ActionButton>
      {state === "failed" ? (
        <p role="alert" className="mt-1 text-[13px] text-ui-danger">
          {t("openFailed")}
        </p>
      ) : null}
    </div>
  );
}
