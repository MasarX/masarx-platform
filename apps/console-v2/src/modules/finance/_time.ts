// _time.ts: waiting time and time against a promise, kept short enough to read in a table cell.
import { fill, type Translate } from '@/lib/i18n';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Past this many days the exact age helps nobody, so the label says "Over 30 days". */
export const MAX_SHOWN_DAYS = 30;

export type FmtNumber = (n: number, opts?: Intl.NumberFormatOptions) => string;

/** A narrow duration ("45m", "6h", "3d"), or null when it is longer than MAX_SHOWN_DAYS. */
export function shortDuration(ms: number, fmtNumber: FmtNumber): string | null {
  const span = Math.max(0, ms);
  if (span > MAX_SHOWN_DAYS * DAY) return null;
  const [value, unit] =
    span < HOUR
      ? [Math.floor(span / 60_000), 'minute']
      : span < 3 * DAY
        ? [Math.floor(span / HOUR), 'hour']
        : [Math.floor(span / DAY), 'day'];
  return fmtNumber(value as number, { style: 'unit', unit: unit as string, unitDisplay: 'narrow' });
}

/** How long something has waited, or null when the start time is unreadable. */
export function waitingLabel(start: string, now: Date, t: Translate, fmtNumber: FmtNumber): string | null {
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) return null;
  return (
    shortDuration(now.getTime() - startMs, fmtNumber) ??
    fill(t('financeUi.time.overMax'), { n: fmtNumber(MAX_SHOWN_DAYS) })
  );
}

export interface PromiseState {
  late: boolean;
  tone: 'info' | 'warn' | 'danger';
  /** "31h left", "6h late" or "Over 30 days late". */
  label: string;
  /** The bare duration, or null when it is over the shown limit. */
  time: string | null;
}

/** Time against a promise of `hours` from `start`. */
export function promiseState(
  start: string,
  hours: number,
  now: Date,
  t: Translate,
  fmtNumber: FmtNumber,
): PromiseState | null {
  const startMs = Date.parse(start);
  if (!Number.isFinite(startMs)) return null;
  const left = startMs + hours * HOUR - now.getTime();
  const late = left <= 0;
  const time = shortDuration(Math.abs(left), fmtNumber);
  return {
    late,
    tone: late ? 'danger' : left <= DAY ? 'warn' : 'info',
    time,
    label: time
      ? fill(t(late ? 'financeUi.time.late' : 'financeUi.time.left'), { time })
      : late
        ? fill(t('financeUi.time.lateOverMax'), { n: fmtNumber(MAX_SHOWN_DAYS) })
        : fill(t('financeUi.time.left'), {
            time: fill(t('financeUi.time.overMax'), { n: fmtNumber(MAX_SHOWN_DAYS) }),
          }),
  };
}
