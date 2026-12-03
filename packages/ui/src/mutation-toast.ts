"use client";

import type { ToastOptions } from "./use-toast";
import { createUiTranslator } from "./i18n";
import { formatUiError } from "./utils";

type MutationToastOptions = {
  successMessage?: string;
  errorMessage?: string;
  onRetry?: () => void;
};

type ToastFn = (options: ToastOptions) => string;

/**
 * Wraps an async mutation promise with success/error toasts.
 *
 * On success: shows a green toast with the successMessage.
 * On error: shows a red toast with the errorMessage and translated copy plus any
 *           opaque reference; the thrown text itself is never shown.
 *
 * Usage with useToast():
 *   const { toast } = useToast();
 *   await withMutationToast(toast, myAsyncFn(), { successMessage: "Saved!" });
 */
export async function withMutationToast<T>(
  toast: ToastFn,
  promise: Promise<T>,
  options: MutationToastOptions = {}
): Promise<T> {
  const t = createUiTranslator("ui.mutationToast");
  const {
    successMessage = t("success"),
    errorMessage = t("failed"),
    onRetry,
  } = options;

  try {
    const result = await promise;
    toast({
      title: successMessage,
      tone: "success",
    });
    return result;
  } catch (err: unknown) {
    toast({
      title: errorMessage,
      description: formatUiError(err, t("failedDescription")),
      tone: "error",
      durationMs: 10000,
      action: onRetry ? { label: t("retry"), onClick: onRetry } : undefined,
    });
    throw err;
  }
}
