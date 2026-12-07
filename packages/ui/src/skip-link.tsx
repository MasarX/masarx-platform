import * as React from "react";
import type { AbstractIntlMessages } from "next-intl";
import { focusRingClasses } from "./form-classes";
import { createUiTranslator } from "./i18n";
import { cn } from "./utils";

type SkipLinkProps = {
  href?: string;
  label?: string;
  locale?: string;
  messages?: AbstractIntlMessages;
  className?: string;
};

function resolveSkipToContentOverride(messages?: AbstractIntlMessages): string | null {
  if (!messages || typeof messages !== "object" || Array.isArray(messages)) return null;
  const ui = (messages as Record<string, unknown>).ui;
  if (!ui || typeof ui !== "object" || Array.isArray(ui)) return null;
  const appShell = (ui as Record<string, unknown>).appShell;
  if (!appShell || typeof appShell !== "object" || Array.isArray(appShell)) return null;
  const value = (appShell as Record<string, unknown>).skipToContent;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Visible-on-focus skip link to the primary main landmark.
 */
export function SkipLink({
  href = "#main-content",
  label,
  locale,
  messages,
  className,
}: SkipLinkProps) {
  const t = createUiTranslator("ui.appShell", { locale });
  const text = label?.trim() || resolveSkipToContentOverride(messages) || t("skipToContent");

  return (
    <nav aria-label={text}>
      <a
        href={href}
        className={cn(
          "sr-only focus:not-sr-only focus:fixed focus:start-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-ui-surface focus:px-3 focus:py-2 focus:text-sm focus:text-ui-ink focus:shadow-soft",
          focusRingClasses,
          className
        )}
      >
        {text}
      </a>
    </nav>
  );
}
