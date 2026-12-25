import { useCallback } from 'react';
import { useI18n } from '@/lib/i18n';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Whole units, largest first and at most two: 350328 minutes is 243 days 6 hours. */
export function durationParts(
  ms: number,
): Array<[value: number, unit: 'day' | 'hour' | 'minute' | 'second' | 'millisecond']> {
  const value = Math.max(0, ms);
  if (value < SECOND) return [[Math.round(value), 'millisecond']];
  if (value < MINUTE) return [[Math.floor(value / 100) / 10, 'second']];
  const pair =
    value >= DAY
      ? ([
          [DAY, 'day'],
          [HOUR, 'hour'],
        ] as const)
      : value >= HOUR
        ? ([
            [HOUR, 'hour'],
            [MINUTE, 'minute'],
          ] as const)
        : ([
            [MINUTE, 'minute'],
            [SECOND, 'second'],
          ] as const);
  const [[large, largeUnit], [small, smallUnit]] = pair;
  const rest = Math.floor((value % large) / small);
  const head: [number, 'day' | 'hour' | 'minute'] = [Math.floor(value / large), largeUnit];
  return rest ? [head, [rest, smallUnit]] : [head];
}

/** Formats a length of time in the app language, such as "1.8s" or "3d 4h". */
export function useFmtDuration(): (ms: number | null | undefined) => string {
  const { fmtNumber } = useI18n();
  return useCallback(
    (ms) =>
      ms == null || !Number.isFinite(ms)
        ? '—'
        : durationParts(ms)
            .map(([value, unit]) => fmtNumber(value, { style: 'unit', unit, unitDisplay: 'narrow' }))
            .join(' '),
    [fmtNumber],
  );
}
