// ClientUpdateDeliveries.tsx: what was sent to one client's system, and the key that signs it.
// No address, header, body or raw error is read here; the server answers with a reason only.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useDrawer } from '@/hooks/useOverlay';
import { getLookups } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import {
  DELIVERIES_SHOWN,
  selfServiceRefusal,
  type ClientUpdateDelivery,
} from '@/lib/data-source/self-service';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import {
  useChangeClientUpdateKey,
  useClientUpdateDeliveries,
  useClientUpdatesState,
  useSendClientUpdate,
} from '@/lib/self-service-queries';

const ROOT = 'selfService.updates';
const TONES: Record<ClientUpdateDelivery['state'], ChipKind> = {
  delivered: 'good',
  failed: 'danger',
  sending: 'info',
  skipped: 'neutral',
};

export function ClientUpdateDeliveries({ clientId }: { clientId: string }) {
  const { t, fmtDateTime } = useI18n();
  const canRead = useCapability(CAP.CLIENTS_READ);
  const state = useClientUpdatesState(clientId, canRead);
  const deliveries = useClientUpdateDeliveries(clientId, canRead);
  const send = useSendClientUpdate(clientId);
  const drawer = useDrawer();
  if (!canRead) return <StateView kind="denied" capability={CAP.CLIENTS_READ} />;
  if (deliveries.isError) return <StateView kind="error" onRetry={() => void deliveries.refetch()} />;
  if (!deliveries.data) return <StateView kind="loading" />;

  const about = (row: ClientUpdateDelivery) => {
    if (row.kind === 'test') return t(`${ROOT}.test`);
    const status = getLookups('shipment_status').find((entry) => entry.value === row.shipment_status);
    return status?.label ?? t(`${ROOT}.update`);
  };
  const reason = (row: ClientUpdateDelivery) => (row.problem ? t(`${ROOT}.problems.${row.problem}`) : '');
  const run = (failedId: string | null) =>
    send.mutate(failedId, {
      onSuccess: () => {
        drawer.close();
        pushToast(t(`${ROOT}.${failedId ? 'retried' : 'tested'}`), 'good');
      },
      onError: (error) =>
        pushToast(t(`selfService.refusals.${selfServiceRefusal(error)}`, t(`${ROOT}.sendFailed`)), 'danger'),
    });

  const columns: DataTableColumn<ClientUpdateDelivery>[] = [
    { key: 'created_at', label: t(`${ROOT}.time`), type: 'datetime', format: 'datetime', sortable: true },
    {
      key: 'shipment_status',
      label: t(`${ROOT}.what`),
      sortable: true,
      render: (_raw, row) => about(row),
      searchText: about,
    },
    {
      key: 'tracking_number',
      label: t(`${ROOT}.shipment`),
      mono: true,
      sortable: true,
      render: (raw) => (raw ? <bdi>{String(raw)}</bdi> : '—'),
    },
    {
      key: 'state',
      label: t(`${ROOT}.result`),
      sortable: true,
      filterable: true,
      phone: 'status',
      render: (_raw, row) => (
        <Chip label={t(`${ROOT}.states.${row.state}`)} kind={TONES[row.state]} size="xs" />
      ),
      searchText: (row) => t(`${ROOT}.states.${row.state}`),
    },
    { key: 'response_code', label: t(`${ROOT}.code`), mono: true, sortable: true, filterable: true },
  ];

  return (
    <div data-testid="client-update-deliveries">
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
        <Button
          label={t(`${ROOT}.sendTest`)}
          iconName="refresh"
          capability={CAP.CLIENTS_WRITE}
          disabled={!state.data?.url || send.isPending}
          onClick={() => run(null)}
        />
        {state.data && !state.data.url ? <span className="field__hint">{t(`${ROOT}.noAddress`)}</span> : null}
      </div>
      {deliveries.data.total > DELIVERIES_SHOWN ? (
        <p className="field__hint">{fill(t(`${ROOT}.latest`), { count: DELIVERIES_SHOWN })}</p>
      ) : null}
      <DataTable
        viewKey="client.update-deliveries"
        columns={columns}
        rows={deliveries.data.items}
        emptyText={t(`${ROOT}.none`)}
        defaultView={{ sort: 'created_at', sortDir: 'desc' }}
        onRowClick={(row) =>
          drawer.open({
            title: about(row),
            size: 'sm',
            body: (
              <div data-testid="client-update-delivery">
                <KvGrid
                  rows={[
                    { key: 'time', label: t(`${ROOT}.time`), value: fmtDateTime(row.created_at) },
                    { key: 'shipment', label: t(`${ROOT}.shipment`), value: row.tracking_number ?? '—' },
                    { key: 'result', label: t(`${ROOT}.result`), value: t(`${ROOT}.states.${row.state}`) },
                    { key: 'code', label: t(`${ROOT}.code`), value: String(row.response_code ?? '—') },
                    ...(reason(row)
                      ? [{ key: 'reason', label: t(`${ROOT}.reason`), value: reason(row) }]
                      : []),
                  ]}
                />
                {row.state === 'failed' ? (
                  <Button
                    label={t(`${ROOT}.sendAgain`)}
                    iconName="refresh"
                    kind="primary"
                    capability={CAP.CLIENTS_WRITE}
                    onClick={() => run(row.id)}
                  />
                ) : null}
              </div>
            ),
          })
        }
      />
      {drawer.node}
    </div>
  );
}

export function ClientUpdateKey({ clientId }: { clientId: string }) {
  const { t, fmtDateTime } = useI18n();
  const canRead = useCapability(CAP.CLIENTS_READ);
  const state = useClientUpdatesState(clientId, canRead);
  const change = useChangeClientUpdateKey(clientId);
  const [asking, setAsking] = useState<'rotate' | 'remove' | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  if (!canRead) return <StateView kind="denied" capability={CAP.CLIENTS_READ} />;
  if (state.isError) return <StateView kind="error" onRetry={() => void state.refetch()} />;
  if (!state.data) return <StateView kind="loading" />;

  const run = (action: 'rotate' | 'remove') =>
    change.mutate(action, {
      onSuccess: (key) => {
        setSecret(key);
        setAsking(null);
      },
      onError: (error) =>
        pushToast(t(`selfService.refusals.${selfServiceRefusal(error)}`, t(`${ROOT}.key.failed`)), 'danger'),
    });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret ?? '');
      pushToast(t(`${ROOT}.key.copied`), 'good');
    } catch {
      pushToast(t(`${ROOT}.key.copyFailed`), 'warn');
    }
  };

  return (
    <div style={{ textAlign: 'start' }} data-testid="client-update-key">
      <p style={{ marginBottom: 12 }}>{t(`${ROOT}.key.about`)}</p>
      {state.data.signing ? (
        <KvGrid
          rows={[
            {
              key: 'since',
              label: t(`${ROOT}.key.since`),
              value: fmtDateTime(state.data.signing_since ?? ''),
            },
            ...(state.data.previous_key_until
              ? [
                  {
                    key: 'old',
                    label: t(`${ROOT}.key.oldUntil`),
                    value: fmtDateTime(state.data.previous_key_until),
                  },
                ]
              : []),
          ]}
        />
      ) : null}
      {secret ? (
        <div role="status" style={{ margin: '12px 0' }}>
          <p style={{ fontWeight: 600 }}>{t(`${ROOT}.key.once`)}</p>
          <code
            dir="ltr"
            className="mono"
            style={{ display: 'block', overflowWrap: 'anywhere', margin: '6px 0' }}
          >
            {secret}
          </code>
          <Button label={t(`${ROOT}.key.copy`)} iconName="copy" onClick={() => void copy()} />
        </div>
      ) : null}
      {asking ? <p>{t(`${ROOT}.key.${asking}Ask`)}</p> : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        {asking ? (
          <>
            <Button
              label={t(`${ROOT}.key.${asking}`)}
              kind={asking === 'remove' ? 'danger' : 'primary'}
              disabled={change.isPending}
              onClick={() => run(asking)}
            />
            <Button label={t(`${ROOT}.key.cancel`)} kind="ghost" onClick={() => setAsking(null)} />
          </>
        ) : state.data.signing ? (
          <>
            <Button
              label={t(`${ROOT}.key.rotate`)}
              capability={CAP.CLIENTS_WRITE}
              onClick={() => setAsking('rotate')}
            />
            <Button
              label={t(`${ROOT}.key.remove`)}
              kind="ghost"
              capability={CAP.CLIENTS_WRITE}
              onClick={() => setAsking('remove')}
            />
          </>
        ) : (
          <Button
            label={t(`${ROOT}.key.create`)}
            kind="primary"
            capability={CAP.CLIENTS_WRITE}
            disabled={change.isPending}
            onClick={() => run('rotate')}
          />
        )}
      </div>
    </div>
  );
}
