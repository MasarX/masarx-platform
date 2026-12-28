"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import {
  isAuthorizationUiError,
  isCapabilityDeniedMessage,
  getUiErrorMessage,
  isStatementTimeoutUiError,
} from "../../../../../../packages/ui/src/utils";
import { isTabularLimitError } from "../../../../../../packages/ui/src/resource-import/tabular-file-limits";

/** The server says these in English only; each becomes one plain sentence with what to do next. */
const KNOWN: [RegExp, string][] = [
  [/legacy \.xls|unsupported file format/i, "format"],
  [/file is empty|no data rows|no staged rows/i, "empty"],
  [/row limit/i, "rows"],
  [/byte limit|safe size limit/i, "size"],
  [
    /safe worksheet limits|readable worksheet|parsing worker|parsing timed out/i,
    "unreadable",
  ],
  [/no readable column headers/i, "headings"],
  [/no import columns matched/i, "noMatch"],
  [/is inactive/i, "inactive"],
  [
    /choose an import organization|requires organization|outside the current|does not match|mismatch/i,
    "owner",
  ],
  [/not found/i, "gone"],
  [/already terminal/i, "ended"],
  [/blocked rows|unresolved targets/i, "blocked"],
  [/missing .*service configuration/i, "unavailable"],
];

export function uploadErrorKey(error: unknown): string {
  const message = getUiErrorMessage(error) ?? "";
  if (isTabularLimitError(message))
    return message === "fileSize"
      ? "size"
      : message === "rows"
        ? "rows"
        : "unreadable";
  // Before the sign-in check: the server sends these refusals with the same code.
  if (/only platform staff can import it/i.test(message)) return "platformOnly";
  if (/it belongs to the whole organization/i.test(message))
    return "organizationOnly";
  if (isAuthorizationUiError(error) || /^unauthorized/i.test(message))
    return "signIn";
  if (
    isCapabilityDeniedMessage(message) ||
    /permission|requires tenant/i.test(message)
  )
    return "denied";
  if (isStatementTimeoutUiError(error)) return "slow";
  return KNOWN.find(([pattern]) => pattern.test(message))?.[1] ?? "other";
}

export function useUploadWords() {
  const t = useTranslations("portal.import");
  return React.useMemo(
    () => ({
      error: (error: unknown) => t(`errors.${uploadErrorKey(error)}`),
      /** The same, for an upload that is read back and has no file on the page. */
      openError: (error: unknown) => {
        const key = uploadErrorKey(error);
        return t(
          ["gone", "signIn", "denied"].includes(key)
            ? `errors.${key}`
            : "errors.open",
        );
      },
      /** What is wrong with a value; a code without words is shown as readable words. */
      problem: (code: string, fallback?: string | null) =>
        t.has(`problems.${code}`)
          ? t(`problems.${code}`)
          : fallback?.trim() || code.replace(/_/g, " "),
    }),
    [t],
  );
}
