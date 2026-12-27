// Requests to change a webhook token: ask, approve or refuse, and mark as done.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { StateView } from '@/components/StateView';
import {
  AskForTokenChange,
  TokenRequestActions,
  TokenRequestChip,
  TokenRequestFacts,
} from '@/components/TokenRequest';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useTokenRequests, type TokenRequest } from '@/lib/token-requests-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';

export interface TokenSource {
  id: string;
  name?: string | null;
}

export function TokenRequests({
  sources,
  isAsking,
  onCloseAsk,
}: {
  sources: TokenSource[];
  isAsking: boolean;
  onCloseAsk: () => void;
}) {
  const { t } = useI18n();
  const go = useConsoleNavigator();
  const requests = useTokenRequests(undefined, true);
  const [openId, setOpenId] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState('');
  const selected = requests.data?.find((request) => request.id === openId) ?? null;
  const nameOf = (request: TokenRequest) => request.source_name || t('workflowGaps.tokens.otherSource');

  const columns: Array<DataTableColumn<TokenRequest>> = [
    {
      key: 'source_name',
      label: t('workflowGaps.tokens.source'),
      sortable: true,
      filterable: true,
      phone: 'name',
      render: (_raw, row) => <bdi>{nameOf(row)}</bdi>,
    },
    {
      key: 'status',
      label: t('tokenRequests.statusLabel'),
      sortable: true,
      phone: 'status',
      searchText: (row) => t(`tokenRequests.status.${row.status}`),
      render: (_raw, row) => <TokenRequestChip status={row.status} />,
    },
    {
      key: 'requested_by_name',
      label: t('tokenRequests.askedBy'),
      sortable: true,
      filterable: true,
      phone: 'detail',
      render: (_raw, row) => <bdi>{row.requested_by_name || t('tokenRequests.somebody')}</bdi>,
    },
    {
      key: 'requested_at',
      label: t('tokenRequests.askedAt'),
      format: 'datetime',
      sortable: true,
      phone: 'detail',
    },
    { key: 'reason', label: t('tokenRequests.reasonGiven'), filterable: true, hidden: true },
  ];

  return (
    <div data-testid="token-requests">
      <h3 className="eyebrow" style={{ padding: '4px 16px', margin: 0 }}>
        {t('tokenRequests.title')}
      </h3>
      {requests.isPending ? <StateView kind="loading" /> : null}
      {requests.isError ? (
        <StateView
          kind="error"
          title={t('tokenRequests.loadFailed')}
          onRetry={() => void requests.refetch()}
        />
      ) : null}
      {requests.isSuccess ? (
        <DataTable<TokenRequest>
          columns={columns}
          rows={requests.data}
          viewKey="token_requests"
          entityKind="token_request"
          onRowClick={(row) => setOpenId(row.id)}
          emptyText={t('tokenRequests.empty')}
        />
      ) : null}
      <Drawer
        open={Boolean(selected)}
        title={selected ? nameOf(selected) : undefined}
        onClose={() => setOpenId(null)}
      >
        {selected ? (
          <>
            <TokenRequestFacts request={selected} />
            <div style={{ padding: '8px 14px 0', textAlign: 'start' }}>
              <TokenRequestActions
                key={selected.id}
                request={selected}
                changeToken={
                  <Button
                    label={t('tokenRequests.openSource')}
                    kind="primary"
                    capability={CAP.WEBHOOKS_READ}
                    onClick={() =>
                      go(`/integrations/sources?focus=${encodeURIComponent(selected.source_id)}`)
                    }
                  />
                }
              />
            </div>
          </>
        ) : null}
      </Drawer>
      <Drawer open={isAsking} title={t('tokenRequests.ask')} onClose={onCloseAsk}>
        <div style={{ padding: '8px 14px 0', textAlign: 'start' }}>
          <label className="field">
            <span className="field__label">{t('workflowGaps.tokens.source')}</span>
            <select value={sourceId} onChange={(event) => setSourceId(event.target.value)}>
              <option value="">{t('tokenRequests.chooseSource')}</option>
              {sources.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.name || t('workflowGaps.tokens.otherSource')}
                </option>
              ))}
            </select>
          </label>
          <AskForTokenChange
            source={sources.find((source) => source.id === sourceId) ?? null}
            onDone={() => {
              setSourceId('');
              onCloseAsk();
            }}
          />
        </div>
      </Drawer>
    </div>
  );
}
