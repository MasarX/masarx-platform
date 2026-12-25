// alert-codes.ts: plain names for the level, channel and status codes stored on alerts.
import { lookupRow } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import type { Translate } from '@/lib/i18n';

export type AlertCodeKind = 'severity' | 'channel' | 'triggerStatus';

export const ALERT_LOOKUPS: Record<AlertCodeKind, string> = {
  severity: 'alert_severity',
  channel: 'alert_channel',
  triggerStatus: 'alert_trigger_status',
};

/** Plain name for a stored alert code, in the active language when the catalog has one. */
export function alertCodeLabel(kind: AlertCodeKind, value: unknown, t: Translate): string {
  return (
    catalogLabel(t, `platformAlerts.codes.${kind}`, value) ??
    lookupRow(ALERT_LOOKUPS[kind], String(value ?? ''))?.label ??
    humanizeToken(value, '—')
  );
}
