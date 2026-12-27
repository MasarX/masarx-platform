// Webhook token requests, and the changes that were made, newest first. No read here carries the token itself.
import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useCompleteResourceList, useResourceList } from '@/lib/queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { isFailedEvent } from '@/modules/insights/_event-status';
import { statusName } from '@/modules/insights/_names';
import { TokenRequests } from './access-token-requests';
import { ToolFacts } from './tool-tabs';

/** The read is over all recorded events; this is the one a token change records. */
const TOKEN_CHANGED = 'webhook_source.token_rotated';

interface TokenChange extends Record<string, unknown> {
  id: string;
  resource_id?: string | null;
  correlation_id?: string | null;
  status?: string | null;
  error_reason?: string | null;
  created_at: string;
  processed_at?: string | null;
}

interface TokenChangeRow extends TokenChange {
  source: string;
  follow_up: string;
}

export function TokenChanges() {
  const { t, locale, fmtDateTime } = useI18n();
  const text = (key: string) => t(`workflowGaps.tokens.${key}`);
  const go = useConsoleNavigator();
  const canRead = useCapability(CAP.TOKEN_ROTATION_READ);
  const canReadSources = useCapability(CAP.WEBHOOKS_READ);
  const [openId, setOpenId] = useState<string | null>(null);
  const [isAsking, setIsAsking] = useState(false);
  const changes = useCompleteResourceList<TokenChange>(
    'token_rotation_requests',
    { filter: { event_type: TOKEN_CHANGED } },
    { enabled: canRead },
  );
  const sources = useResourceList<{ id: string; name?: string | null }>('webhook_sources', undefined, {
    enabled: canRead && canReadSources,
  });
  const rows = useMemo<TokenChangeRow[]>(() => {
    const names = new Map((sources.data?.rows ?? []).map((source) => [source.id, source.name]));
    return (changes.data?.rows ?? []).map((row) => ({
      ...row,
      source: names.get(row.resource_id ?? '') || t('workflowGaps.tokens.otherSource'),
      follow_up: statusName(row.status, t, locale),
    }));
  }, [changes.data, sources.data, t, locale]);
  const selected = rows.find((row) => row.id === openId) ?? null;

  if (!canRead) return <StateView kind="denied" capability={CAP.TOKEN_ROTATION_READ} hint={text('denied')} />;
  if (changes.isPending) return <StateView kind="loading" />;
  if (changes.isError) {
    return <StateView kind="error" title={text('loadFailed')} onRetry={() => void changes.refetch()} />;
  }

  const followUp = (row: TokenChangeRow) => (
    <Chip label={row.follow_up} kind={isFailedEvent(row) ? 'danger' : 'neutral'} size="xs" />
  );
  const columns: Array<DataTableColumn<TokenChangeRow>> = [
    {
      key: 'source',
      label: text('source'),
      sortable: true,
      filterable: true,
      phone: 'name',
      render: (raw) => <bdi>{String(raw)}</bdi>,
    },
    { key: 'created_at', label: text('when'), format: 'datetime', sortable: true, phone: 'detail' },
    {
      key: 'follow_up',
      label: text('followUp'),
      sortable: true,
      filterable: true,
      phone: 'status',
      render: (_raw, row) => followUp(row),
    },
    { key: 'processed_at', label: text('finished'), format: 'datetime', sortable: true, hidden: true },
  ];

  return (
    <section data-testid="access-token-changes">
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: '10px 16px',
        }}
      >
        <p className="state__hint" style={{ margin: 0, flex: '1 1 220px', maxWidth: '80ch' }}>
          {text('about')}
        </p>
        <Button
          label={text('change')}
          iconName="rotate"
          kind="ghost"
          capability={CAP.WEBHOOKS_WRITE}
          onClick={() => go('/integrations/sources')}
        />
        <Button
          label={t('tokenRequests.ask')}
          kind="primary"
          capability={CAP.TOKEN_ROTATION_REQUEST}
          onClick={() => setIsAsking(true)}
        />
      </div>
      <TokenRequests
        sources={sources.data?.rows ?? []}
        isAsking={isAsking}
        onCloseAsk={() => setIsAsking(false)}
      />
      <h3 className="eyebrow" style={{ padding: '12px 16px 4px', margin: 0 }}>
        {t('tokenRequests.changes')}
      </h3>
      <DataTable<TokenChangeRow>
        columns={columns}
        rows={rows}
        viewKey="token_changes"
        entityKind="token_change"
        onRowClick={(row) => setOpenId(row.id)}
        emptyText={text('empty')}
      />
      <Drawer
        open={Boolean(selected)}
        title={selected?.source}
        onClose={() => setOpenId(null)}
        footer={
          selected?.correlation_id ? (
            <Button
              label={text('trail')}
              kind="ghost"
              onClick={() => go(`/insights/traces?cor=${encodeURIComponent(selected.correlation_id!)}`)}
            />
          ) : null
        }
      >
        {selected ? (
          <>
            <ToolFacts
              rows={[
                [text('when'), <bdi key="when">{fmtDateTime(selected.created_at)}</bdi>],
                [text('followUp'), followUp(selected)],
                ...(selected.processed_at
                  ? [[text('finished'), fmtDateTime(selected.processed_at)] as [string, string]]
                  : []),
              ]}
            />
            {isFailedEvent(selected) ? <p className="state__hint">{text('problem')}</p> : null}
          </>
        ) : null}
      </Drawer>
    </section>
  );
}
