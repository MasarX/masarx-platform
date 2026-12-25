// OrganizationTimeNote.tsx: names the zone of typed times for a person who reads times in another zone.
import { fill, useI18n } from '@/lib/i18n';
import { timeZoneName } from '@/lib/my-time-zone';

/** Typed times always mean the organization's zone. Nothing is shown to people who read times in that zone too. */
export function OrganizationTimeNote() {
  const { t, locale, timeZone, displayTimeZone } = useI18n();
  if (timeZone === displayTimeZone) return null;
  return (
    <p className="field__hint" data-testid="organization-time-note">
      {fill(t('personalTime.typed'), { zone: timeZoneName(timeZone, locale) })}
    </p>
  );
}
