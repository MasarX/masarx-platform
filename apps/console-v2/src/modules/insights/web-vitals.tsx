import { useState } from 'react';
import { Button } from '@/components/Button';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { useCapability } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useResourceList } from '@/lib/queries';

interface WebVitalsRollup {
  id: string;
  surface: string;
  route: string;
  release: string;
  lcp_p75_ms: number | null;
  inp_p75_ms: number | null;
  cls_p75: number | null;
  lcp_samples: number;
  inp_samples: number;
  cls_samples: number;
  last_seen_at: string | null;
}

const TABLE_STYLE = { width: '100%', borderCollapse: 'collapse' } as const;
const CELL_STYLE = {
  padding: '10px 12px',
  borderBottom: '1px solid var(--line)',
  textAlign: 'start',
} as const;

export function WebVitalsModule() {
  const { t, fmtNumber, fmtDateTime } = useI18n();
  const duration = (ms: number | null) =>
    ms == null ? '—' : fmtNumber(ms, { style: 'unit', unit: 'millisecond', maximumFractionDigits: 2 });
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const [paging, setPaging] = useState<{ page: number; page_size?: number }>({ page: 0 });
  const query = useResourceList<WebVitalsRollup>('web_vitals_rollups', paging, { enabled: canRead });
  const rows = query.data?.rows ?? [];
  const total = query.data?.total ?? 0;
  // A full first page tells us the server's effective limit after tenant caps.
  const pageSize = paging.page_size ?? rows.length;
  const offset = paging.page * pageSize;
  const hasNext = rows.length > 0 && offset + rows.length < total;

  if (!canRead) return <StateView kind="denied" capability={CAP.OBSERVABILITY_READ} />;

  return (
    <div className="module" data-testid="web-vitals-module">
      <PageHeader
        eyebrow={t('insightsWebVitals.eyebrow')}
        titleAccent={t('insightsWebVitals.titleAccent')}
        titlePlain={t('insightsWebVitals.titlePlain')}
        pills={[
          <span key="rows" className="chip chip--neutral">
            {fmtNumber(total)} {t('insightsWebVitals.groups')}
          </span>,
        ]}
      />
      {query.isError ? (
        <StateView
          kind="error"
          hint={t('insightsWebVitals.states.error')}
          onRetry={() => void query.refetch()}
        />
      ) : query.isLoading ? (
        <StateView kind="loading" hint={t('insightsWebVitals.states.loading')} />
      ) : rows.length === 0 ? (
        <StateView kind="empty" hint={t('insightsWebVitals.states.empty')} />
      ) : (
        <div className="table-wrap">
          <table style={TABLE_STYLE}>
            <caption className="sr-only">{t('insightsWebVitals.tableCaption')}</caption>
            <thead>
              <tr>
                {[
                  t('insightsWebVitals.columns.surface'),
                  t('insightsWebVitals.columns.route'),
                  t('insightsWebVitals.columns.release'),
                  t('insightsWebVitals.columns.lcp'),
                  t('insightsWebVitals.columns.inp'),
                  t('insightsWebVitals.columns.cls'),
                  t('insightsWebVitals.columns.samples'),
                  t('insightsWebVitals.columns.lastSeen'),
                ].map((label) => (
                  <th key={label} style={CELL_STYLE} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td style={CELL_STYLE}>{row.surface}</td>
                  <td style={{ ...CELL_STYLE, fontFamily: 'var(--font-mono)' }}>
                    <bdi>{row.route}</bdi>
                  </td>
                  <td style={{ ...CELL_STYLE, fontFamily: 'var(--font-mono)' }}>
                    <bdi>{row.release}</bdi>
                  </td>
                  <td style={CELL_STYLE}>{duration(row.lcp_p75_ms)}</td>
                  <td style={CELL_STYLE}>{duration(row.inp_p75_ms)}</td>
                  <td style={CELL_STYLE}>{row.cls_p75 == null ? '—' : fmtNumber(row.cls_p75)}</td>
                  <td style={CELL_STYLE}>
                    {fmtNumber(Math.max(row.lcp_samples ?? 0, row.inp_samples ?? 0, row.cls_samples ?? 0))}
                  </td>
                  <td style={CELL_STYLE}>{row.last_seen_at ? fmtDateTime(row.last_seen_at) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="state__hint" style={{ marginTop: 12 }}>
            {t('insightsWebVitals.privacyHint')}
          </p>
        </div>
      )}
      {(paging.page > 0 || hasNext) && (
        <nav
          aria-label={t('platformRecords.pages')}
          style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--s-2)' }}
        >
          <Button
            label={t('platformRecords.previousPage')}
            disabled={!paging.page || query.isLoading}
            onClick={() => setPaging({ page: paging.page - 1, page_size: pageSize })}
          />
          {rows.length > 0 && (
            <span role="status">
              {fill(t('platformRecords.range'), {
                from: fmtNumber(offset + 1),
                to: fmtNumber(offset + rows.length),
                total: fmtNumber(total),
              })}
            </span>
          )}
          <Button
            label={t('platformRecords.nextPage')}
            disabled={!hasNext}
            onClick={() => setPaging({ page: paging.page + 1, page_size: pageSize })}
          />
        </nav>
      )}
    </div>
  );
}
