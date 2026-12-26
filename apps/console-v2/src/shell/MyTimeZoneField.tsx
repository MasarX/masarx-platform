// MyTimeZoneField.tsx: the zone the signed-in person reads times in. A choice is saved at once.
import { useId, useState } from 'react';
import { pushToast } from '@/components/toastStore';
import { fill, useI18n } from '@/lib/i18n';
import { timeZoneName, useMyTimeZone, useSaveMyTimeZone } from '@/lib/my-time-zone';

export function MyTimeZoneField({ enabled }: { enabled: boolean }) {
  const { t, locale, timeZone } = useI18n();
  const id = useId();
  const own = useMyTimeZone(enabled);
  const save = useSaveMyTimeZone();
  const [zones] = useState(() => [
    'UTC',
    ...Intl.supportedValuesOf('timeZone').filter((zone) => zone !== 'UTC'),
  ]);
  if (!own.isSuccess) return null;
  const chosen = (save.isPending ? save.variables : own.data) ?? '';
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {t('personalTime.label')}
      </label>
      <select
        id={id}
        value={chosen}
        disabled={save.isPending}
        aria-describedby={`${id}-hint`}
        onChange={(event) =>
          save.mutate(event.target.value || null, {
            onSuccess: () => pushToast(t('personalTime.saved'), 'good'),
          })
        }
      >
        <option value="">{fill(t('personalTime.same'), { zone: timeZoneName(timeZone, locale) })}</option>
        {chosen && !zones.includes(chosen) ? (
          <option value={chosen} translate="no">
            {chosen}
          </option>
        ) : null}
        {zones.map((zone) => (
          <option key={zone} value={zone} translate="no">
            {zone}
          </option>
        ))}
      </select>
      <span className="field__hint" id={`${id}-hint`}>
        {t('personalTime.hint')}
      </span>
      {save.isError ? (
        <p role="alert" style={{ color: 'var(--danger)' }}>
          {t('personalTime.failed')}
        </p>
      ) : null}
    </div>
  );
}
