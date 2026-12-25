"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { formatUiError } from "@masarx/ui/client";

/** The server names each refusal, such as `client_team:own_account`; anything else gets the plain fallback. */
export function useRefusal() {
  const t = useTranslations("portal.account");
  return React.useCallback(
    (cause: unknown, fallback: string) => {
      const message = String(
        (cause as { message?: unknown } | null)?.message ?? "",
      );
      const code = /\b(?:client_team|client_updates|client_api_keys|my_account):([a-z_]+)/.exec(
        message,
      )?.[1];
      return code && t.has(`refusals.${code}`)
        ? t(`refusals.${code}`)
        : formatUiError(cause, fallback);
    },
    [t],
  );
}
