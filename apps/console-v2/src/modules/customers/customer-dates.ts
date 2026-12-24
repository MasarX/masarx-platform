// customer-dates.ts: calendar dates and wall-clock times shown by the customer screens.
import { useCallback, useMemo } from 'react';
import { resolveIntlLocale, useI18n } from '@/lib/i18n';

const DAY_MS = 86_400_000;
const CONTRACT_WARNING_DAYS = 30;
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type ContractState = 'open' | 'running' | 'ending' | 'ended';

/** Days from today (in the display zone) to a contract's last day decide its warning. */
export function contractState(
  endDate: string | null | undefined,
  timeZone: string,
  now = new Date(),
): ContractState {
  if (!endDate) return 'open';
  const end = Date.parse(endDate.slice(0, 10));
  if (Number.isNaN(end)) return 'open';
  const today = Date.parse(new Intl.DateTimeFormat('en-CA', { timeZone }).format(now));
  const days = Math.round((end - today) / DAY_MS);
  if (days < 0) return 'ended';
  return days <= CONTRACT_WARNING_DAYS ? 'ending' : 'running';
}

/** Date in the app locale. A calendar date keeps its day in every zone. */
export function useFmtDate(): (value: string | null | undefined) => string {
  const { fmtDateTime } = useI18n();
  return useCallback(
    (value) =>
      value
        ? fmtDateTime(CALENDAR_DATE.test(value) ? `${value}T12:00:00Z` : value, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
            calendar: 'gregory',
          })
        : '—',
    [fmtDateTime],
  );
}

/** A stored wall-clock time such as "22:00:00" in the app locale, with a 12-hour clock. */
export function useFmtClock(): (value: string | null | undefined) => string {
  const { locale } = useI18n();
  return useMemo(() => {
    const clock = new Intl.DateTimeFormat(resolveIntlLocale(locale), {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'UTC',
    });
    return (value) => {
      const match = /^(\d{1,2}):(\d{2})/.exec(value ?? '');
      if (!match) return value || '—';
      return clock.format(new Date(Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2]))));
    };
  }, [locale]);
}
