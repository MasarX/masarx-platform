// driver-hours.tsx: today's driving time in one table line.
import type { DutySegment } from '@/components/HoursOfServiceMeter';
import type { ChipKind } from '@/components/Chip';
import { Chip } from '@/components/Chip';
import { lookupRow } from '@/lib/api';
import { humanizeToken } from '@/lib/display-text';
import { fill, useT } from '@/lib/i18n';
import { useDriverHoursOfService, useResolveSettings } from '@/lib/queries';
import { LoadBar } from '../queue-ui';

function clock(minutes: number): string {
  const whole = Math.max(0, Math.floor(minutes));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** Whole hours read as "11"; a limit such as 10.5 hours stays exact as "10:30". */
function limitClock(minutes: number): string {
  return minutes % 60 === 0 ? String(minutes / 60) : clock(minutes);
}

function minutesCounted(
  segments: DutySegment[],
  flag: 'counts_for_drive_time' | 'counts_for_on_duty',
): number {
  return segments.reduce(
    (sum, segment) =>
      lookupRow('duty_status', segment.type)?.metadata?.[flag] === true ? sum + segment.durationMinutes : sum,
    0,
  );
}

export function DriverHoursCell({ driverId, state }: { driverId: string; state?: string | null }) {
  const t = useT();
  const hours = useDriverHoursOfService(driverId);
  // Limits and the warning point come only from driver_safety_policy; a missing one is shown, never assumed.
  const policy = useResolveSettings('driver_safety_policy', undefined);
  const value = policy.data?.value as
    { hos_limits?: { daily?: { driving: number; on_duty: number } }; hos_warn_pct?: number } | undefined;
  const limits = value?.hos_limits?.daily;
  const warnPct = value?.hos_warn_pct;
  const today = hours.data?.today ?? [];

  if (today.length === 0 || policy.isLoading) {
    if (!state) return <>—</>;
    const row = lookupRow('driver_hours_of_service_state', state);
    return (
      <Chip
        size="xs"
        label={row?.label ?? humanizeToken(state)}
        kind={(row?.tone as ChipKind | undefined) ?? 'neutral'}
      />
    );
  }
  if (!limits) return <Chip size="xs" kind="danger" label={t('fleetDrivers.hos.dailyLimitsMissing')} />;
  if (typeof warnPct !== 'number')
    return <Chip size="xs" kind="danger" label={t('fleetDrivers.hos.warnMissing')} />;

  const driving = minutesCounted(today, 'counts_for_drive_time');
  const onDuty = minutesCounted(today, 'counts_for_on_duty');
  const over = driving > limits.driving || onDuty > limits.on_duty;
  const near = (driving / limits.driving) * 100 >= warnPct || (onDuty / limits.on_duty) * 100 >= warnPct;
  const summary = fill(t('shell.hos.summaryAria'), {
    driving: clock(driving),
    drivingLimit: clock(limits.driving),
    onDuty: clock(onDuty),
    onDutyLimit: clock(limits.on_duty),
  });
  return (
    <span title={summary}>
      <LoadBar
        value={driving}
        max={limits.driving}
        text={`${clock(driving)}/${limitClock(limits.driving)}`}
        tone={over ? 'danger' : near ? 'warn' : undefined}
      />
      <span className="sr-only">{summary}</span>
    </span>
  );
}
