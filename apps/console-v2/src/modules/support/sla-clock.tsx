// sla-clock.tsx: how long is left to answer an open case, or how late it is.
import { fill, resolveIntlLocale, useI18n } from '@/lib/i18n';

const MINUTE_MS = 60_000;

/** Minutes up to an hour, hours up to two days, then whole days. */
function span(ms: number): { value: number; unit: 'minute' | 'hour' | 'day' } {
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 60) return { value: Math.max(1, minutes), unit: 'minute' };
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? { value: hours, unit: 'hour' } : { value: Math.floor(hours / 24), unit: 'day' };
}

/** Starts with a dot: it sits on a line that already holds other facts. */
export function SlaClock({ dueAt, now }: { dueAt: string | null | undefined; now: Date }) {
  const { locale, t, fmtDateTime } = useI18n();
  const due = Date.parse(dueAt ?? '');
  if (Number.isNaN(due)) return null;
  const left = due - now.getTime();
  const { value, unit } = span(Math.abs(left));
  const time = new Intl.NumberFormat(resolveIntlLocale(locale), {
    style: 'unit',
    unit,
    unitDisplay: 'short',
  }).format(value);
  return (
    <>
      <span aria-hidden="true">·</span>
      <bdi
        title={fmtDateTime(due)}
        style={{ whiteSpace: 'nowrap', color: left < 0 ? 'var(--danger-ink)' : undefined }}
      >
        {fill(t(left < 0 ? 'supportViews.late' : 'supportViews.left'), { time })}
      </bdi>
    </>
  );
}
