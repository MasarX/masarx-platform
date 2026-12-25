// pickup-reschedule-form.tsx: move the window of a pickup request, with a preview of the change.
import { useId, useRef, useState, type FormEvent } from 'react';
import { OrganizationTimeNote } from '@/components/OrganizationTimeNote';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import type { PickupRescheduleResult } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { dateInputValueInZone, dateTimeInputValueInZone, zonedDateTimeInputToUtc } from '@/lib/date-input';
import { fill, useI18n } from '@/lib/i18n';
import { useReschedulePickup, useResolveSettings } from '@/lib/queries';
import './pickup-request-form.css';

export interface ReschedulablePickup {
  shipment_id: string;
  requested_window_start_at?: string | null;
  requested_window_end_at?: string | null;
}

const DAY_MS = 86_400_000;

/** Server refusals with their own message; any other code reads as a general failure. */
const REFUSALS = new Set([
  'pickup_request_not_found',
  'pickup_status_not_allowed',
  'pickup_wave_started',
  'window_outside_wave',
  'window_in_past',
  'window_end_before_start',
]);

export function PickupRescheduleForm({
  request,
  onDone,
  onCancel,
}: {
  request: ReschedulablePickup;
  onDone: () => void;
  onCancel: () => void;
}) {
  const fieldId = useId();
  const { t, timeZone, fmtDateTime } = useI18n();
  const reschedule = useReschedulePickup();
  const pickupPolicy = useResolveSettings('pickup_policy', undefined);
  const policy = pickupPolicy.data?.value as
    | { default_window_start?: string; default_window_end?: string; default_reschedule_offsets?: number[] }
    | undefined;

  const [pickedDate, setPickedDate] = useState<string | null>(null);
  const [pickedStart, setPickedStart] = useState<string | null>(null);
  const [pickedEnd, setPickedEnd] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<{ text: string; field?: 'window' | 'reason' } | null>(null);
  const [preview, setPreview] = useState<PickupRescheduleResult | null>(null);
  // The same input keeps its key, so a retry after a lost reply cannot apply twice.
  const attempt = useRef({ input: '', key: '' });

  if (pickupPolicy.isLoading) return <StateView kind="loading" />;

  const offset = policy?.default_reschedule_offsets?.[0];
  const offsetMs = typeof offset === 'number' ? offset * 1000 : DAY_MS;
  const currentTime = (instant?: string | null) =>
    instant ? dateTimeInputValueInZone(new Date(instant), timeZone).slice(11) : '';
  const date = pickedDate ?? dateInputValueInZone(new Date(Date.now() + offsetMs), timeZone);
  const start = pickedStart ?? policy?.default_window_start ?? currentTime(request.requested_window_start_at);
  const end = pickedEnd ?? policy?.default_window_end ?? currentTime(request.requested_window_end_at);

  function edit(set: (value: string) => void) {
    return (event: { target: { value: string } }) => {
      set(event.target.value);
      setError(null);
      setPreview(null);
    };
  }

  function show(instant: string | null | undefined) {
    return instant
      ? fmtDateTime(instant, {
          // The same zone as the times typed below it.
          timeZone,
          weekday: 'short',
          day: 'numeric',
          month: 'short',
          hour: 'numeric',
          minute: '2-digit',
        })
      : '—';
  }

  async function send(dryRun: boolean) {
    const startAt = zonedDateTimeInputToUtc(`${date}T${start}`, timeZone);
    const endAt = zonedDateTimeInputToUtc(`${date}T${end}`, timeZone);
    if (!startAt || !endAt) {
      setError({ text: t('modules.pickups.invalidWindowTime'), field: 'window' });
      return;
    }
    if (endAt <= startAt) {
      setError({ text: t('pickups.reschedule.errors.window_end_before_start'), field: 'window' });
      return;
    }
    if (!reason.trim()) {
      setError({ text: t('pickups.reschedule.errors.reason_required'), field: 'reason' });
      return;
    }
    const input = {
      pickup_request_id: request.shipment_id,
      window_start_at: startAt,
      window_end_at: endAt,
      reason: reason.trim(),
    };
    const inputText = JSON.stringify(input);
    if (attempt.current.input !== inputText) attempt.current = { input: inputText, key: crypto.randomUUID() };
    setError(null);
    try {
      const result = await reschedule.mutateAsync(
        dryRun ? { ...input, dry_run: true } : { ...input, idempotency_key: attempt.current.key },
      );
      if (!result.ok) {
        const code = String(result.error?.code ?? '');
        setPreview(null);
        setError({
          text: t(`pickups.reschedule.errors.${REFUSALS.has(code) ? code : 'failed'}`),
          field: code.startsWith('window_') ? 'window' : undefined,
        });
      } else if (dryRun) {
        setPreview(result);
      } else {
        pushToast(t('pickups.toast.rescheduled'), 'good');
        onDone();
      }
    } catch (cause) {
      const denied = /42501|requires shipments\.write|permission denied/i.test(
        cause instanceof Error ? cause.message : '',
      );
      setPreview(null);
      setError({ text: t(`pickups.reschedule.errors.${denied ? 'denied' : 'failed'}`) });
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void send(false);
  }

  const errorId = `${fieldId}-error`;
  const invalid = (field: 'window' | 'reason') =>
    error?.field === field ? { 'aria-invalid': true, 'aria-describedby': errorId } : {};

  return (
    <form className="pickup-form" noValidate onSubmit={submit}>
      <p className="state__hint">
        {fill(t('pickups.reschedule.current'), {
          start: show(request.requested_window_start_at),
          end: show(request.requested_window_end_at),
        })}
      </p>
      <div className="field">
        <label htmlFor={`${fieldId}-date`} className="field__label">
          {t('pickups.reschedule.newDate')}
        </label>
        <input
          id={`${fieldId}-date`}
          type="date"
          min={dateInputValueInZone(new Date(), timeZone)}
          value={date}
          onChange={edit(setPickedDate)}
          {...invalid('window')}
        />
      </div>
      <div className="pickup-form__grid">
        <div className="field">
          <label htmlFor={`${fieldId}-start`} className="field__label">
            {t('pickups.form.windowStart')}
          </label>
          <input
            id={`${fieldId}-start`}
            type="time"
            value={start}
            onChange={edit(setPickedStart)}
            {...invalid('window')}
          />
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-end`} className="field__label">
            {t('pickups.form.windowEnd')}
          </label>
          <input
            id={`${fieldId}-end`}
            type="time"
            value={end}
            onChange={edit(setPickedEnd)}
            {...invalid('window')}
          />
        </div>
      </div>
      <OrganizationTimeNote />
      <div className="field">
        <label htmlFor={`${fieldId}-reason`} className="field__label">
          {t('pickups.reschedule.reason')}
        </label>
        <input
          id={`${fieldId}-reason`}
          value={reason}
          aria-required
          onChange={edit(setReason)}
          {...invalid('reason')}
        />
      </div>
      {error ? (
        <p id={errorId} role="alert" className="pickup-form__error">
          {error.text}
        </p>
      ) : null}
      <div role="status">
        {preview ? (
          <p className="state__hint">
            {preview.changed
              ? fill(t('pickups.reschedule.preview'), {
                  start: show(preview.window_start_at),
                  end: show(preview.window_end_at),
                })
              : t('pickups.reschedule.noChange')}
            {preview.changed && preview.route_run_ids?.length
              ? ` ${t('pickups.reschedule.waveMoves')}`
              : null}
          </p>
        ) : null}
      </div>
      <div className="pickup-form__actions">
        <Button label={t('common.cancel')} kind="ghost" onClick={onCancel} />
        <Button
          label={t('common.preview')}
          kind="ghost"
          capability={CAP.SHIPMENTS_WRITE}
          disabled={reschedule.isPending}
          onClick={() => void send(true)}
        />
        <Button
          label={t('pickups.reschedule.apply')}
          kind="primary"
          type="submit"
          capability={CAP.SHIPMENTS_WRITE}
          disabled={reschedule.isPending}
        />
      </div>
    </form>
  );
}
