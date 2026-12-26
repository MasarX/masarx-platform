// Requests a return. The server creates a new shipment for the way back and leaves the original as it is.
import { useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { getLookups, ui_list_resource_v1 } from '@/lib/api';
import type { ShipmentReturnError, ShipmentReturnResult } from '@/lib/data-source/shipment-return';
import { fill, useI18n } from '@/lib/i18n';
import { localizedLookupLabel } from '@/lib/lookup-label';
import { useShipmentOperationOptions } from '@/lib/queries';
import { useRequestShipmentReturn } from '@/lib/shipment-tools-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { Field, fieldControl } from './recipient-fields';
import { isPermissionDeniedError } from './shipment-display';
import './shipment-create.css';
import './recipient-form.css';
import './shipment-tools.css';

export interface ReturnTarget {
  id: string;
  tracking_number?: string | null;
}

const ERROR_ID = 'shipment-return-error';
const NUMBER_ID = 'shipment-return-number';
const REASON_ID = 'shipment-return-reason';

const REFUSALS: Record<string, string> = {
  shipment_status_not_allowed: 'shipmentReturn.statusNotAllowed',
  shipment_return_already_open: 'shipmentReturn.alreadyOpen',
  shipment_return_already_completed: 'shipmentReturn.alreadyCompleted',
  workflow_template_missing: 'shipmentReturn.notConfigured',
};

export function ShipmentReturnForm({ shipment, onClose }: { shipment?: ReturnTarget; onClose: () => void }) {
  const { t, locale, fmtList } = useI18n();
  const go = useConsoleNavigator();
  const request = useRequestShipmentReturn();
  const [target, setTarget] = useState<ReturnTarget | null>(shipment ?? null);
  const [number, setNumber] = useState('');
  const [finding, setFinding] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ShipmentReturnResult | null>(null);
  // Kept while the outcome is unknown, so sending again after a lost reply cannot create a second return.
  const attempt = useRef<{ content: string; key: string } | null>(null);

  const optionsQuery = useShipmentOperationOptions(target?.id);
  const guard = optionsQuery.data?.operations?.return;
  const allowed = guard?.allowed === true;
  const control = fieldControl(error && !target ? NUMBER_ID : undefined, ERROR_ID);

  function blockedText(): string {
    const statuses = (getLookups('shipment_status') ?? []) as Array<{ value: string; label: string }>;
    const labels = (guard?.allowed_statuses ?? []).flatMap((value) => {
      const row = statuses.find((item) => item.value === value);
      return row ? [localizedLookupLabel('shipment_status', row, locale)] : [];
    });
    return labels.length
      ? fill(t('shipmentReturn.allowedStatuses'), { statuses: fmtList(labels) })
      : t('shipmentReturn.statusNotAllowed');
  }

  async function find() {
    const identifier = number.trim();
    if (finding) return;
    if (!identifier) {
      setError(t('shipmentReturn.numberRequired'));
      return;
    }
    setFinding(true);
    setError(null);
    try {
      const { rows } = await ui_list_resource_v1<ReturnTarget & Record<string, unknown>>('shipments', {
        filter: { identifier },
        page_size: 2,
      });
      if (rows.length === 1) setTarget(rows[0]!);
      else setError(t(rows.length ? 'shipmentReturn.severalFound' : 'shipmentReturn.notFound'));
    } catch (cause) {
      setError(t(isPermissionDeniedError(cause) ? 'shipmentReturn.denied' : 'shipmentReturn.findFailed'));
    } finally {
      setFinding(false);
    }
  }

  async function submit() {
    if (!target || !allowed || request.isPending) return;
    const content = JSON.stringify([target.id, reason.trim()]);
    if (attempt.current?.content !== content) attempt.current = { content, key: crypto.randomUUID() };
    setError(null);
    try {
      setResult(
        await request.mutateAsync({ shipmentId: target.id, reason, idempotencyKey: attempt.current.key }),
      );
    } catch (cause) {
      const { code } = cause as ShipmentReturnError;
      if (code) attempt.current = null;
      setError(
        t(
          code
            ? (REFUSALS[code] ?? 'shipmentReturn.failed')
            : isPermissionDeniedError(cause)
              ? 'shipmentReturn.denied'
              : 'shipmentReturn.notConfirmed',
        ),
      );
    }
  }

  const busy = finding || request.isPending;
  const footer = result ? (
    <>
      <Button
        label={t('shipmentReturn.done')}
        kind={result.returnShipmentId ? 'ghost' : 'primary'}
        onClick={onClose}
      />
      {result.returnShipmentId ? (
        <Button
          label={t('shipmentReturn.openReturn')}
          kind="primary"
          onClick={() => {
            onClose();
            go(`/operate/shipments?focus=${encodeURIComponent(result.returnShipmentId!)}`);
          }}
        />
      ) : null}
    </>
  ) : (
    <>
      {error ? (
        <p id={ERROR_ID} role="alert" className="shipment-create__error">
          {error}
        </p>
      ) : null}
      <Button label={t('common.cancel')} kind="ghost" onClick={onClose} disabled={busy} />
      {target ? (
        <Button
          label={t(request.isPending ? 'shipmentReturn.sending' : 'shipmentReturn.request')}
          kind="primary"
          disabled={!allowed || busy}
          onClick={() => void submit()}
        />
      ) : (
        <Button
          label={t(finding ? 'shipmentReturn.finding' : 'shipmentReturn.find')}
          kind="primary"
          disabled={busy}
          onClick={() => void find()}
        />
      )}
    </>
  );

  return (
    <Modal
      open
      title={t('shipmentReturn.request')}
      className="shipment-create recipient-form"
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={footer}
    >
      <div className="shipment-create__group-body recipient-form__body">
        {target ? (
          <p className="shipment-tools__target">
            <span>
              {t('shipmentReturn.shipment')}{' '}
              <strong>
                <bdi>{target.tracking_number || t('shipmentReturn.selected')}</bdi>
              </strong>
            </span>
            {!shipment && !result ? (
              <Button
                label={t('shipmentReturn.change')}
                kind="ghost"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setTarget(null);
                  setError(null);
                }}
              />
            ) : null}
          </p>
        ) : null}
        {result ? (
          <div role="status" className="shipment-tools__result">
            <p>
              {t(
                result.alreadyRequested
                  ? 'shipmentReturn.alreadyRequested'
                  : result.completed
                    ? 'shipmentReturn.created'
                    : 'shipmentReturn.started',
              )}
            </p>
            {result.returnTrackingNumber ? (
              <p>
                {t('shipmentReturn.returnNumber')}{' '}
                <strong>
                  <bdi>{result.returnTrackingNumber}</bdi>
                </strong>
              </p>
            ) : null}
          </div>
        ) : !target ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void find();
            }}
          >
            <Field id={NUMBER_ID} label={t('shipmentReturn.number')} required span="full">
              <input
                {...control(NUMBER_ID, true)}
                dir="auto"
                autoComplete="off"
                value={number}
                onChange={(event) => {
                  setNumber(event.target.value);
                  setError(null);
                }}
              />
            </Field>
          </form>
        ) : optionsQuery.isLoading ? (
          <StateView kind="loading" />
        ) : optionsQuery.error ? (
          isPermissionDeniedError(optionsQuery.error) ? (
            <StateView kind="denied" title={t('shipmentReturn.denied')} hint="" />
          ) : (
            <StateView
              kind="error"
              title={t('shipmentReturn.rulesUnavailable')}
              onRetry={() => void optionsQuery.refetch()}
            />
          )
        ) : !allowed ? (
          <p className="shipment-panel__note" role="note">
            {blockedText()}
          </p>
        ) : (
          <>
            <p className="shipment-create__hint">{t('shipmentReturn.effect')}</p>
            <Field id={REASON_ID} label={t('shipmentReturn.reason')} span="full">
              <textarea
                {...control(REASON_ID)}
                rows={3}
                dir="auto"
                value={reason}
                disabled={request.isPending}
                onChange={(event) => setReason(event.target.value)}
              />
            </Field>
          </>
        )}
      </div>
    </Modal>
  );
}
