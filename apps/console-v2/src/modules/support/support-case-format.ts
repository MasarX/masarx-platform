// support-case-format.ts — small formatting helpers and public tracking review types shared by
// the support cases page and its lazily loaded public tracking panels (#412).
import type { Translate } from '@/lib/i18n';
import { formatPayloadCount, type TranslateCount } from '@/lib/payload-count';

export function humanizeKey(value: string): string {
  return value.replace(/[._-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

export function shortReference(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return 'none';
  if (/^[a-z]+_[a-z0-9_]+$/i.test(raw)) {
    return raw.split('_').filter(Boolean).at(-1) ?? raw.slice(-6);
  }
  if (raw.length <= 12) return raw;
  return `${raw.slice(0, 4)}...${raw.slice(-6)}`;
}

export function formatPayloadValue(
  key: string,
  value: unknown,
  t: Translate,
  tCount: TranslateCount,
): string {
  if (value == null || value === '') return t('supportCases.formatPayloadValue.notSet');
  void key;
  if (typeof value === 'object') return formatPayloadCount(value, tCount);
  return String(value);
}

export type PublicTrackingReviewDecision = 'approved' | 'rejected';

export interface PublicTrackingReviewInfo {
  source: string;
  requestType: string | null;
  outcome: string | null;
  channel: string | null;
  trackingNumber: string | null;
  shipmentStatus: string | null;
  changeSummary: string | null;
  changedFields: string[];
  reviewTaskId: string | null;
  beforeSnapshot: Record<string, unknown> | null;
  requestedSnapshot: Record<string, unknown> | null;
  currentSnapshot: Record<string, unknown> | null;
}

/** One value of a mutation response, wherever the RPC nests it. */
export function mutationResponseValue(res: unknown, key: string): string | null {
  if (!res || typeof res !== 'object') return null;
  const value = (res as Record<string, unknown>)[key];
  return value == null ? null : String(value);
}
