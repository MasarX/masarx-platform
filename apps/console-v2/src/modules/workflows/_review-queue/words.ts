import { useMemo } from 'react';
import { lookupRow } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n } from '@/lib/i18n';
import { useFmtDuration } from '../_shared/format';

export type WordCategory = 'task_status' | 'task_priority' | 'task_type' | 'task_action_kind' | 'queue';

export interface DueText {
  late: boolean;
  /** Such as "22m left" or "243d 6h late". */
  text: string;
}

const MINUTE_MS = 60_000;

/** Saved codes, people and times on the review queue, in the app language. */
export function useReviewWords() {
  const { t, locale, fmtNumber } = useI18n();
  const fmtDuration = useFmtDuration();
  return useMemo(() => {
    // Configured labels are written in English, so other languages read the catalog first.
    const label = (category: WordCategory, value: unknown): string => {
      const raw = String(value ?? '').trim();
      if (!raw) return '—';
      // tasks.priority is saved as a number.
      if (category === 'task_priority' && /^\d+$/.test(raw)) {
        return fill(t('workflowReviewQueue.words.priorityNumber'), { number: fmtNumber(Number(raw)) });
      }
      const configured = lookupRow(category, raw)?.label;
      const translated = catalogLabel(t, `workflowReviewQueue.words.${category}`, raw);
      const text =
        (locale === 'ar' ? (translated ?? configured) : (configured ?? translated)) ?? humanizeToken(raw);
      return text.charAt(0).toUpperCase() + text.slice(1);
    };

    /** Whole minutes and at most two units, so an old task reads "243d 6h", not "350328m". */
    const span = (ms: number) =>
      fmtDuration(Math.max(MINUTE_MS, Math.floor(Math.abs(ms) / MINUTE_MS) * MINUTE_MS));

    const due = (iso: string | null | undefined, nowMs: number): DueText | null => {
      const at = iso ? new Date(iso).getTime() : Number.NaN;
      if (!Number.isFinite(at)) return null;
      const late = at <= nowMs;
      return {
        late,
        text: fill(t(`workflowReviewQueue.time.${late ? 'late' : 'left'}`), { value: span(at - nowMs) }),
      };
    };

    const wakes = (iso: string, nowMs: number): string => {
      const ms = new Date(iso).getTime() - nowMs;
      return ms > 0
        ? fill(t('workflowReviewQueue.reviewQueueModule.wakesIn'), { value: span(ms) })
        : t('workflowReviewQueue.time.wakesNow');
    };

    /** "1 hour" in the app language, from the option's own length. */
    const snooze = (option: { label: string; duration_seconds: number }): string => {
      const seconds = Number(option.duration_seconds);
      if (!Number.isFinite(seconds) || seconds <= 0) return option.label;
      const [value, unit] =
        seconds % 86400 === 0
          ? [seconds / 86400, 'day']
          : seconds % 3600 === 0
            ? [seconds / 3600, 'hour']
            : [Math.round(seconds / 60), 'minute'];
      return fmtNumber(value as number, { style: 'unit', unit: unit as string, unitDisplay: 'long' });
    };

    /** Plain help for a task type. Configured help is skipped when it names system functions. */
    const help = (type: string): string => {
      const own = catalogLabel(t, 'workflowReviewQueue.words.help', type);
      if (own) return own;
      const row = lookupRow('task_type', type) as {
        reviewer_description?: string;
        metadata?: { reviewer_description?: string };
      } | null;
      const configured = row?.reviewer_description ?? row?.metadata?.reviewer_description ?? '';
      return configured && !/\w_\w/.test(configured) ? configured : t('workflowReviewQueue.words.noHelp');
    };

    return { label, due, wakes, snooze, help };
  }, [fmtDuration, fmtNumber, locale, t]);
}
