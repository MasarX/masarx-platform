// #2200: the V2 shell's "Clear dead" step. The driver confirms first, as on the
// older Outbox screen, and only then are non-retriable entries reported and removed. React Native free so the jest unit runner covers it;
// the shell passes `confirmMobileV2Action` as `confirm`.

import type { FieldOpsStrings } from "./i18n";
import type { MobileV2ConfirmOptions } from "./mobile-v2-confirm";

export interface MobileV2ClearDeadOutboxParams {
  readonly copy: FieldOpsStrings["outbox"];
  readonly confirm: (options: MobileV2ConfirmOptions) => void;
  /** Reports the dead entries and removes those the server accepts. */
  readonly clear: () => Promise<{ readonly retained: number }>;
  /** Held while a clear runs so a second confirm cannot start another. */
  readonly lock: { current: boolean };
  /** Called when entries stay on the device, because of a refusal or a failure. */
  readonly onRetained: () => void;
}

/** Asks the driver to confirm, then clears. Cancel leaves every entry in place. */
export function confirmMobileV2ClearDeadOutbox(params: MobileV2ClearDeadOutboxParams): void {
  if (params.lock.current) return;
  const { copy } = params;
  params.confirm({
    title: copy.clearDeadConfirmTitle,
    message: copy.clearDeadConfirm,
    cancelLabel: copy.clearDeadCancel,
    confirmLabel: copy.clearDeadConfirmCta,
    destructive: true,
    onConfirm: () => {
      void runMobileV2ClearDeadOutbox(params);
    },
  });
}

async function runMobileV2ClearDeadOutbox(params: MobileV2ClearDeadOutboxParams): Promise<void> {
  if (params.lock.current) return;
  params.lock.current = true;
  try {
    const { retained } = await params.clear();
    if (retained > 0) params.onRetained();
  } catch {
    params.onRetained();
  } finally {
    params.lock.current = false;
  }
}
