import type { ToastTone } from '@/components/toastStore';
import { englishT, fill, type Translate } from '@/lib/i18n-catalog';

export type WebhookReplayToast = {
  message: string;
  tone: ToastTone;
};

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

export function webhookReplayWasPreserved(
  result: Record<string, unknown> | null | undefined,
): boolean {
  if (!result) return false;
  return (
    readString(result, 'status') === 'preserved_terminal_failure' ||
    result.replay_queued === false
  );
}

export function formatWebhookReplayToast(
  actionLabel: 'Retry' | 'Replay',
  result: Record<string, unknown> | null | undefined,
  eventReference: string,
  t: Translate = englishT,
): WebhookReplayToast {
  if (webhookReplayWasPreserved(result)) {
    const key =
      actionLabel === 'Retry'
        ? 'integrationsIntake.intakeModule.retryNotQueued'
        : 'integrationsIntake.intakeModule.replayNotQueued';
    return {
      message: fill(t(key), { reference: eventReference }),
      tone: 'warn',
    };
  }

  const key =
    actionLabel === 'Retry'
      ? 'integrationsIntake.intakeModule.retryQueued'
      : 'integrationsIntake.intakeModule.replayQueued';
  return {
    message: fill(t(key), { reference: eventReference }),
    tone: 'good',
  };
}
