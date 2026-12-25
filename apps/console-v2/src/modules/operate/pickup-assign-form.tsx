// pickup-assign-form.tsx: give one or more pickup waves to an active driver or an approved partner.
import { useId, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import * as api from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import type { PickupChoice } from '@/lib/data-source/field-operations';
import { usePickupAssignmentChoices } from '@/lib/field-operations-queries';
import { fill, useT } from '@/lib/i18n';
import './pickup-request-form.css';

export interface AssignableWave {
  route_run_id?: string;
  driver_user_id?: string | null;
  vehicle_id?: string | null;
  pickup_assignment?: { assignment_mode?: string | null } | null;
}

export interface PickupAssignResult {
  /** Reference of the last wave assigned. */
  waveId: string;
  count: number;
  ownerLabel: string;
}

/** Server refusals of assign_pickup_wave_v1 and the assignment it calls, in the order they are tested. */
const REFUSALS: Array<[RegExp, string]> = [
  [/readback/i, 'unconfirmed'],
  [/partner assignment is disabled/i, 'partner_disabled'],
  [/requires reassignment_reason/i, 'reason_required'],
  [/capacity exceeded/i, 'capacity'],
  [/driver(_user_id)? .*(not active|not found)/i, 'driver_unavailable'],
  [/vehicle(_id)? .*(not active|not found)/i, 'vehicle_unavailable'],
  [/terminal route_run/i, 'closed'],
  [/permission|capability|write scope|tenant scope/i, 'denied'],
];

function refusalKey(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return REFUSALS.find(([pattern]) => pattern.test(message))?.[1] ?? 'failed';
}

function hasOwner(wave: AssignableWave): boolean {
  return !!wave.driver_user_id || wave.pickup_assignment?.assignment_mode === 'partner';
}

export function PickupAssignForm({
  waves,
  orgId,
  onAssigned,
  onDone,
  onCancel,
}: {
  waves: AssignableWave[];
  orgId: string | null;
  /** Runs after any wave was saved, also when others were refused. */
  onAssigned: () => void | Promise<unknown>;
  onDone: (result: PickupAssignResult) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const fieldId = useId();
  const choices = usePickupAssignmentChoices(orgId);
  const only = waves.length === 1 ? waves[0] : undefined;
  const [mode, setMode] = useState<'driver' | 'partner'>('driver');
  const [pickedDriver, setPickedDriver] = useState<string | null>(null);
  const [pickedVehicle, setPickedVehicle] = useState<string | null>(null);
  const [partnerId, setPartnerId] = useState('');
  const [reason, setReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<{ text: string; field?: 'driver' | 'partner' | 'reason' } | null>(null);
  // The same input keeps its key, so a retry after a lost reply cannot assign twice.
  const attempt = useRef({ input: '', key: '', saved: new Set<string>() });

  if (!orgId) return <StateView kind="empty" title={t('fieldOperations.assign.noOrganization')} />;
  if (choices.isLoading) return <StateView kind="loading" />;
  if (!choices.data) {
    return refusalKey(choices.error) === 'denied' || /authority/i.test(choices.error?.message ?? '') ? (
      <StateView
        kind="denied"
        capability={CAP.FLEET_WRITE}
        hint={t('fieldOperations.assign.choicesDenied')}
      />
    ) : (
      <StateView
        kind="error"
        title={t('fieldOperations.assign.choicesFailed')}
        onRetry={() => void choices.refetch()}
      />
    );
  }

  const { drivers, vehicles, partners } = choices.data;
  // The current owner is preselected only while the server still offers it.
  const offered = (list: PickupChoice[], id: string | null | undefined) =>
    list.some((choice) => choice.value === id) ? String(id) : '';
  const driverId = pickedDriver ?? offered(drivers, only?.driver_user_id);
  const vehicleId = pickedVehicle ?? offered(vehicles, only?.vehicle_id);
  const reassigning = waves.some(hasOwner);
  const unchanged = (wave: AssignableWave) =>
    mode === 'driver' && wave.driver_user_id === driverId && (wave.vehicle_id ?? '') === vehicleId;
  const nameOf = (choice: PickupChoice | undefined) => choice?.label || t('fieldOperations.assign.unnamed');

  function edit(set: (value: string) => void) {
    return (event: { target: { value: string } }) => {
      set(event.target.value);
      setError(null);
    };
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const refuse = (key: string, field?: 'driver' | 'partner' | 'reason') =>
      setError({ text: t(`fieldOperations.assign.errors.${key}`), field });
    if (mode === 'driver' && !driverId) return refuse('driver_required', 'driver');
    if (mode === 'partner' && !partnerId) return refuse('partner_required', 'partner');
    if (mode === 'partner' && reassigning && !reason.trim()) return refuse('reason_required', 'reason');

    const partner = partners.find((choice) => choice.value === partnerId);
    const target =
      mode === 'driver'
        ? { driver_user_id: driverId, vehicle_id: vehicleId || null }
        : { partner: { partner_id: partnerId, partner_name: nameOf(partner) } };
    const input = {
      organization_id: orgId,
      ...target,
      ...(reassigning && reason.trim() ? { reassignment_reason: reason.trim() } : {}),
    };
    const inputText = JSON.stringify(input);
    if (attempt.current.input !== inputText) {
      attempt.current = { input: inputText, key: crypto.randomUUID(), saved: new Set() };
    }
    const { key, saved } = attempt.current;
    setSubmitting(true);
    setError(null);
    let waveId = '';
    let refusal = '';
    for (const wave of waves) {
      const routeRunId = wave.route_run_id;
      if (routeRunId && saved.has(routeRunId)) continue;
      if (routeRunId && unchanged(wave)) {
        saved.add(routeRunId);
        continue;
      }
      try {
        if (!routeRunId) throw new Error('missing route_run_id');
        waveId = (
          await api.assign_pickup_wave_v1(routeRunId, {
            ...input,
            route_run_id: routeRunId,
            idempotency_key: `console-v2:pickup-wave-assign:${routeRunId}:${key}`,
            metadata: { source: 'console-v2.operate.pickups.assign' },
          })
        ).wave_id;
        saved.add(routeRunId);
      } catch (cause) {
        refusal ||= refusalKey(cause);
      }
    }
    if (saved.size > 0 || refusal === 'unconfirmed') await onAssigned();
    setSubmitting(false);
    if (refusal) {
      const text = t(`fieldOperations.assign.errors.${refusal}`);
      setError({
        text:
          waves.length > 1
            ? fill(t('fieldOperations.assign.someFailed'), {
                done: saved.size,
                total: waves.length,
                reason: text,
              })
            : text,
      });
      return;
    }
    onDone({
      waveId,
      count: waves.length,
      ownerLabel: nameOf(mode === 'driver' ? drivers.find((choice) => choice.value === driverId) : partner),
    });
  }

  const errorId = `${fieldId}-error`;
  const invalid = (field: 'driver' | 'partner' | 'reason') =>
    error?.field === field ? { 'aria-invalid': true, 'aria-describedby': errorId } : {};
  const options = (list: PickupChoice[]) =>
    list.map((choice) => (
      <option key={choice.value} value={choice.value}>
        {choice.sub ? `${nameOf(choice)} · ${choice.sub}` : nameOf(choice)}
      </option>
    ));

  return (
    <form className="pickup-form" noValidate onSubmit={(event) => void submit(event)}>
      <fieldset className="pickup-form__address">
        <legend className="field__label">{t('fieldOperations.assign.who')}</legend>
        <div className="pickup-form__source">
          {(['driver', 'partner'] as const).map((value) => (
            <label key={value}>
              <input
                type="radio"
                name={`${fieldId}-mode`}
                value={value}
                checked={mode === value}
                onChange={() => {
                  setMode(value);
                  setError(null);
                }}
              />{' '}
              {t(`fieldOperations.assign.${value}Mode`)}
            </label>
          ))}
        </div>
      </fieldset>
      {mode === 'driver' ? (
        <div className="pickup-form__grid pickup-form__grid--stack">
          <div className="field">
            <label htmlFor={`${fieldId}-driver`} className="field__label">
              {t('fieldOperations.assign.driver')}
            </label>
            <select
              id={`${fieldId}-driver`}
              value={driverId}
              onChange={edit(setPickedDriver)}
              {...invalid('driver')}
            >
              <option value="">{t('fieldOperations.assign.choose')}</option>
              {options(drivers)}
            </select>
            {drivers.length === 0 ? (
              <p className="state__hint">{t('fieldOperations.assign.noDrivers')}</p>
            ) : null}
          </div>
          <div className="field">
            <label htmlFor={`${fieldId}-vehicle`} className="field__label">
              {t('fieldOperations.assign.vehicle')}
            </label>
            <select id={`${fieldId}-vehicle`} value={vehicleId} onChange={edit(setPickedVehicle)}>
              <option value="">{t('fieldOperations.assign.noVehicle')}</option>
              {options(vehicles)}
            </select>
          </div>
        </div>
      ) : (
        <div className="field">
          <label htmlFor={`${fieldId}-partner`} className="field__label">
            {t('fieldOperations.assign.partner')}
          </label>
          <select
            id={`${fieldId}-partner`}
            value={partnerId}
            onChange={edit(setPartnerId)}
            {...invalid('partner')}
          >
            <option value="">{t('fieldOperations.assign.choose')}</option>
            {options(partners)}
          </select>
          {partners.length === 0 ? (
            <p className="state__hint">{t('fieldOperations.assign.noPartners')}</p>
          ) : null}
        </div>
      )}
      {reassigning ? (
        <div className="field">
          <label htmlFor={`${fieldId}-reason`} className="field__label">
            {t('fieldOperations.assign.reason')}
          </label>
          <input
            id={`${fieldId}-reason`}
            value={reason}
            aria-required={mode === 'partner'}
            placeholder={mode === 'driver' ? t('pickups.form.optional') : undefined}
            onChange={edit(setReason)}
            {...invalid('reason')}
          />
        </div>
      ) : null}
      {error ? (
        <p id={errorId} role="alert" className="pickup-form__error">
          {error.text}
        </p>
      ) : null}
      <div className="pickup-form__actions">
        <Button label={t('common.cancel')} kind="ghost" onClick={onCancel} />
        <Button
          type="submit"
          label={t('fieldOperations.assign.submit')}
          kind="primary"
          capability={CAP.FLEET_WRITE}
          disabled={submitting || waves.every(unchanged)}
        />
      </div>
    </form>
  );
}
