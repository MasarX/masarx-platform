"use client";

import { useTranslations } from "next-intl";
import { createUiTranslator } from "./i18n";
import { LoadingState } from "./loading-state";

function useLoadingMessage() {
  let t;
  try {
    t = useTranslations("ui.skeleton");
  } catch {
    // Standalone fallbacks can render outside the app's intl provider.
  }
  return t?.has("loading") ? t("loading") : createUiTranslator("ui.skeleton")("loading");
}

/** Shared fallback for Next.js route loading.tsx files. */
export function RouteLoadingPage() {
  const message = useLoadingMessage();
  return <LoadingState variant="page" testId="route-loading-page" message={message} />;
}
