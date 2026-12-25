// ProviderHealthDrawer.tsx: one provider's latest signal with the safety switches that protect it.
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { lookupRow } from '@/lib/api';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n } from '@/lib/i18n';
import {
  nextTryAt,
  switchState,
  type CircuitBreakerRow,
  type ProviderRow,
  type SwitchState,
} from './_provider-health';

export interface SwitchReadback {
  provider_id: string;
  operation_name: string;
  state: string;
  health_status: string;
  decision_log_id?: string;
  correlation_id?: string;
  decision_point: 'operator_reset' | 'recovery_probe';
}

export interface SwitchError {
  provider_id: string;
  operation_name: string;
  message: string;
}

export type SwitchAction = 'reset' | 'probe';

export function ProviderStatusChip({ value }: { value: string | null }) {
  const { t } = useI18n();
  if (!value) return <Chip label={t('integrationsHealth.status.notChecked')} kind="neutral" size="xs" />;
  const row = lookupRow('provider_health', value);
  return (
    <Chip
      label={t(`integrationsHealth.status.${value}`, row?.label ?? humanizeToken(value))}
      kind={(row?.tone as ChipKind) ?? 'neutral'}
      size="xs"
    />
  );
}

const SWITCH_KIND: Record<SwitchState, ChipKind> = {
  open: 'danger',
  half_open: 'warn',
  closed: 'neutral',
  other: 'warn',
  none: 'neutral',
};

export function SwitchChip({ state, raw }: { state: SwitchState; raw?: string }) {
  const { t } = useI18n();
  const label = state === 'other' && raw ? humanizeToken(raw) : t(`integrationsHealth.switchState.${state}`);
  return <Chip label={label} kind={SWITCH_KIND[state]} size="xs" />;
}

export function PersonChip({ required }: { required: boolean }) {
  const { t } = useI18n();
  return required ? (
    <Chip label={t('integrationsHealth.interventionChip.required')} kind="danger" size="xs" />
  ) : (
    <span>{t('integrationsHealth.interventionChip.notRequired')}</span>
  );
}

function useCells() {
  const { fmtDateTime, fmtNumber } = useI18n();
  const isolate = (value: ReactNode) => <bdi>{value}</bdi>;
  return {
    text: (value: unknown) => (value == null || value === '' ? null : isolate(String(value))),
    // Not the grid's own mono style: that one starts from the left in Arabic too.
    code: (value: unknown) => (value ? <bdi className="mono">{String(value)}</bdi> : null),
    time: (value: unknown) => (value ? isolate(fmtDateTime(String(value))) : null),
    percent: (value: number | null | undefined) =>
      value == null
        ? null
        : isolate(
            fmtNumber(Number(value), {
              style: 'percent',
              minimumFractionDigits: 1,
              maximumFractionDigits: 1,
            }),
          ),
    millis: (value: number | null | undefined) =>
      value == null
        ? null
        : isolate(
            fmtNumber(Math.round(Number(value)), {
              style: 'unit',
              unit: 'millisecond',
              unitDisplay: 'short',
            }),
          ),
  };
}

function SafetySwitch({
  row,
  providerName,
  readback,
  error,
  pending,
  onAction,
}: {
  row: CircuitBreakerRow;
  providerName: string;
  readback: SwitchReadback | null;
  error: string | null;
  pending: SwitchAction | null;
  onAction: (action: SwitchAction, row: CircuitBreakerRow) => void;
}) {
  const { t, fmtNumber } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const cell = useCells();
  const state = switchState(row);
  const action: SwitchAction | null = state === 'open' ? 'reset' : state === 'half_open' ? 'probe' : null;
  const rows: KvRow[] = [
    {
      key: 'errors',
      label: t('integrationsHealth.detail.failureRate'),
      value: cell.percent(row.failure_rate),
    },
    { key: 'next', label: t('integrationsHealth.detail.nextProbe'), value: cell.time(nextTryAt(row)) },
    {
      key: 'person',
      label: t('integrationsHealth.detail.intervention'),
      value: <PersonChip required={Boolean(row.manual_intervention_required)} />,
    },
    {
      key: 'reopens',
      label: t('integrationsHealth.detail.reopens'),
      value: cell.text(fmtNumber(Number(row.reopen_count ?? 0))),
    },
    { key: 'opened', label: t('integrationsHealth.detail.opened'), value: cell.time(row.opened_at) },
    { key: 'changed', label: t('integrationsHealth.detail.changed'), value: cell.time(row.updated_at) },
    {
      key: 'failure',
      label: t('integrationsHealth.detail.lastFailure'),
      value: cell.time(row.last_failure_at),
    },
    {
      key: 'success',
      label: t('integrationsHealth.detail.lastSuccess'),
      value: cell.time(row.last_success_at),
    },
    {
      key: 'check',
      label: t('integrationsHealth.detail.lastHealth'),
      value: row.last_health_status ? <ProviderStatusChip value={row.last_health_status} /> : null,
    },
    {
      key: 'checked',
      label: t('integrationsHealth.detail.lastHealthAt'),
      value: cell.time(row.last_health_at),
    },
    {
      key: 'error',
      label: t('integrationsHealth.detail.lastError'),
      value: cell.text(row.last_health_error),
    },
    {
      key: 'code',
      label: t('integrationsHealth.detail.operationCode'),
      value: cell.code(row.operation_name),
    },
  ];
  return (
    <section
      data-testid="safety-switch"
      aria-label={humanizeToken(row.operation_name)}
      style={{ display: 'grid', gap: 8, minWidth: 0 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <strong>
          <bdi>{humanizeToken(row.operation_name)}</bdi>
        </strong>
        <SwitchChip state={state} raw={row.state} />
        <div style={{ flex: 1 }} />
        {action ? (
          <Button
            label={
              pending === action
                ? t(`integrationsHealth.healthModule.${action === 'reset' ? 'resetting' : 'probing'}`)
                : t(
                    `integrationsHealth.healthModule.${action === 'reset' ? 'resetBreaker' : 'runRecoveryProbe'}`,
                  )
            }
            iconName={action === 'reset' ? 'check' : 'play'}
            kind="primary"
            disabled={pending != null}
            anyCapabilities={[CAP.INTEGRATIONS_WRITE, CAP.INTEGRATION_PLUGINS_WRITE]}
            onClick={() => setConfirming(true)}
          />
        ) : null}
      </div>
      {action ? (
        <Modal
          open={confirming}
          title={fill(t('integrationsHealth.confirm.title'), { provider: providerName })}
          onClose={() => setConfirming(false)}
          footer={
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <Button
                label={t('integrationsHealth.confirm.cancel')}
                kind="ghost"
                onClick={() => setConfirming(false)}
              />
              <Button
                label={t('integrationsHealth.healthModule.resetBreaker')}
                kind="primary"
                disabled={pending != null}
                anyCapabilities={[CAP.INTEGRATIONS_WRITE, CAP.INTEGRATION_PLUGINS_WRITE]}
                onClick={() => {
                  setConfirming(false);
                  onAction(action, row);
                }}
              />
            </div>
          }
        >
          <p style={{ margin: 0 }}>{t('integrationsHealth.confirm.text')}</p>
        </Modal>
      ) : null}
      <KvGrid rows={rows} />
      {readback ? (
        <div data-testid="provider-circuit-reset-readback" role="status">
          <div className="section-eyebrow" style={{ paddingInline: 0 }}>
            {readback.decision_point === 'recovery_probe'
              ? t('integrationsHealth.healthModule.recoveryProbeConfirmed')
              : t('integrationsHealth.healthModule.resetConfirmed')}
          </div>
          <KvGrid
            rows={[
              {
                key: 'state',
                label: t('integrationsHealth.detail.circuitState'),
                value: (
                  <SwitchChip state={switchState({ ...row, state: readback.state })} raw={readback.state} />
                ),
              },
              {
                key: 'health',
                label: t('integrationsHealth.detail.providerHealth'),
                value: <ProviderStatusChip value={readback.health_status} />,
              },
              {
                key: 'correlation',
                label: t('integrationsHealth.detail.correlation'),
                value: cell.code(readback.correlation_id),
              },
              {
                key: 'decision',
                label: t('integrationsHealth.detail.decisionLog'),
                value: cell.code(readback.decision_log_id),
              },
            ]}
          />
        </div>
      ) : null}
      {error ? <StateView kind="error" hint={error} /> : null}
    </section>
  );
}

/** Two providers can share a call name, so a result belongs to a provider and a call. */
function isFor(result: SwitchReadback | SwitchError, row: CircuitBreakerRow): boolean {
  return result.provider_id === row.provider_id && result.operation_name === row.operation_name;
}

export function ProviderHealthDrawer({
  row,
  readback,
  error,
  pending,
  onAction,
}: {
  row: ProviderRow;
  readback: SwitchReadback | null;
  error: SwitchError | null;
  pending: SwitchAction | null;
  onAction: (action: SwitchAction, row: CircuitBreakerRow) => void;
}) {
  const { t } = useI18n();
  const cell = useCells();
  const health = row.health;
  return (
    <div data-testid="provider-health-drawer" style={{ display: 'grid', gap: 10, minWidth: 0 }}>
      <div className="section-eyebrow" style={{ paddingInline: 0 }}>
        {t('integrationsHealth.providerHealthDrawer.relatedCircuitBreakers')}
      </div>
      {row.switches.length ? (
        row.switches.map((entry) => (
          <SafetySwitch
            key={entry.operation_name}
            row={entry}
            providerName={row.provider_name}
            readback={readback && isFor(readback, entry) ? readback : null}
            error={error && isFor(error, entry) ? error.message : null}
            pending={pending}
            onAction={onAction}
          />
        ))
      ) : (
        <p className="state__hint">{t('integrationsHealth.providerHealthDrawer.noCircuitBreakerIs')}</p>
      )}
      <div className="section-eyebrow" style={{ paddingInline: 0 }}>
        {t('integrationsHealth.providerHealthDrawer.latestProviderSignal')}
      </div>
      <KvGrid
        rows={[
          {
            key: 'status',
            label: t('integrationsHealth.detail.status'),
            value: <ProviderStatusChip value={row.status} />,
          },
          {
            key: 'success',
            label: t('integrationsHealth.detail.success24h'),
            value: cell.percent(row.success_rate_24h),
          },
          {
            key: 'errors',
            label: t('integrationsHealth.detail.errorRate24h'),
            value: cell.percent(row.error_rate_24h),
          },
          {
            key: 'latency',
            label: t('integrationsHealth.detail.averageLatency'),
            value: cell.millis(row.avg_latency_ms),
          },
          {
            key: 'checked',
            label: t('integrationsHealth.detail.lastCheck'),
            value: cell.time(row.created_at),
          },
          { key: 'error', label: t('integrationsHealth.detail.error'), value: cell.text(row.error_message) },
          {
            key: 'provider',
            label: t('integrationsHealth.detail.providerId'),
            value: cell.code(row.provider_id),
          },
          {
            key: 'correlation',
            label: t('integrationsHealth.detail.correlation'),
            value: cell.code(health?.correlation_id),
          },
          {
            key: 'decision',
            label: t('integrationsHealth.detail.decisionLog'),
            value: cell.code(health?.decision_log_id),
          },
        ]}
      />
    </div>
  );
}
