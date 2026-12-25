// _audit-details.tsx: one audit row. Before and after first, the raw record second.
import { useState, type ReactNode } from 'react';
import { fillNodes, useI18n } from '@/lib/i18n';
import { prettyOperatorJson } from '@/lib/operator-redaction';
import type { AuditTableChangeRow } from './_audit-records';
import { fieldChanges, type AuditChangeWords } from './_audit-change';
import { CurlBlock } from './_components';
import { buildCurlGet } from './_shared';
import { InsightsTabs } from './_tabs';

const DETAIL_STYLE = {
  display: 'grid',
  gap: '6px',
  fontSize: '12px',
  textAlign: 'start',
  padding: '12px 0',
} as const;
const VALUE_STYLE = { whiteSpace: 'normal', overflowWrap: 'anywhere' } as const;
const RAW_STYLE = {
  background: 'var(--paper-3)',
  padding: '10px',
  borderRadius: '4px',
  fontSize: '11px',
  margin: '12px 0 0',
  overflow: 'auto',
} as const;

export interface AuditDetailsProps {
  row: AuditTableChangeRow;
  item: string;
  words: AuditChangeWords;
  op: ReactNode;
  who: string | null;
}

export function AuditDetails({ row, item, words, op, who }: AuditDetailsProps) {
  const { t, fmtDateTime } = useI18n();
  const [tab, setTab] = useState('changes');
  const changes = fieldChanges(row);
  const notAvailable = t('common.notAvailable');
  const line = (key: string, name: string, value: unknown) => (
    <div>
      {fillNodes(t(`insightsAudit.drawer.${key}`), {
        [name]: value ? <bdi>{String(value)}</bdi> : notAvailable,
      })}
    </div>
  );

  return (
    <div data-testid="audit-drawer-body">
      <p>
        <strong>
          <bdi>{words.summary(row)}</bdi>
        </strong>
      </p>
      <InsightsTabs
        label={t('insightsAudit.drawer.title')}
        value={tab}
        onChange={setTab}
        tabs={[
          { key: 'changes', label: t('insightsAudit.drawer.beforeAfter') },
          { key: 'raw', label: t('insightsAudit.drawer.rawRecord') },
        ]}
      >
        {tab === 'changes' ? (
          <>
            {changes.length > 0 ? (
              <table className="dt__table">
                <thead>
                  <tr>
                    <th scope="col">{t('insightsAudit.drawer.field')}</th>
                    <th scope="col">{t('insightsAudit.drawer.before')}</th>
                    <th scope="col">{t('insightsAudit.drawer.after')}</th>
                  </tr>
                </thead>
                <tbody>
                  {changes.map((change) => (
                    <tr key={change.field}>
                      <td style={VALUE_STYLE}>
                        <bdi>{words.field(change.field)}</bdi>
                      </td>
                      <td style={VALUE_STYLE}>
                        <bdi>{words.value(change.before)}</bdi>
                      </td>
                      <td style={VALUE_STYLE}>
                        <bdi>{words.value(change.after)}</bdi>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="state__hint">{t('insightsAudit.drawer.noValues')}</p>
            )}
            <h3 className="eyebrow" style={{ marginTop: '12px' }}>
              {t('insightsAudit.drawer.heading')}
            </h3>
            <div style={DETAIL_STYLE}>
              {line('recordType', 'table', row.table_name)}
              {line('item', 'item', item)}
              <div>{fillNodes(t('insightsAudit.drawer.change'), { op })}</div>
              {line('changedBy', 'status', who ?? row.changed_by)}
              {line('activityReference', 'status', row.correlation_id)}
              {line('changedAt', 'at', row.created_at ? fmtDateTime(row.created_at) : null)}
            </div>
          </>
        ) : (
          <>
            {/* A scrolling block needs keyboard focus. */}
            <pre
              className="mono"
              dir="ltr"
              tabIndex={0}
              aria-label={t('insightsAudit.drawer.rawRecord')}
              style={RAW_STYLE}
            >
              {prettyOperatorJson(row)}
            </pre>
            {row.id ? (
              <CurlBlock
                caption={t('insightsAudit.drawer.copyCurl')}
                value={buildCurlGet({
                  table: 'audit_table_changes',
                  predicate: `id=eq.${encodeURIComponent(row.id)}`,
                })}
              />
            ) : null}
          </>
        )}
      </InsightsTabs>
    </div>
  );
}
