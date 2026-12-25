// vehicle-fuel.tsx: fuel bar with its number, and the word "Low" when the tank is under the tenant's limit.
import { useI18n } from '@/lib/i18n';
import { LoadBar } from '../queue-ui';
import { fuelState, type FuelBands } from './fuel-state';

const TONES = { low: 'danger', watch: 'warn', ok: undefined, unknown: undefined } as const;

export function FuelCell({ value, bands }: { value: unknown; bands: FuelBands | undefined }) {
  const { t, fmtNumber } = useI18n();
  if (typeof value !== 'number' || !Number.isFinite(value)) return <>—</>;
  const share = Math.max(0, Math.min(1, value));
  const state = fuelState(value, bands);
  return (
    <span className="fuel-cell">
      <LoadBar
        value={share}
        max={1}
        text={fmtNumber(share, { style: 'percent', maximumFractionDigits: 0 })}
        tone={TONES[state]}
      />
      {state === 'low' ? <span className="fuel-cell__low">{t('fleetVehicles.fuelLow')}</span> : null}
    </span>
  );
}
