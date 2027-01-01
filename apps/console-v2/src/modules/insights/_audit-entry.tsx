// _audit-entry.tsx: one audit trail entry in the side panel. What changed first, then the facts around it.
import type { AuditEvent } from '@/lib/api';
import { KvGrid } from '@/components/KvGrid';
import { useI18n } from '@/lib/i18n';
import { prettyOperatorJson } from '@/lib/operator-redaction';
import { auditFieldChanges, type AuditWords } from './_audit-words';

const VALUE_STYLE = { whiteSpace: 'normal', overflowWrap: 'anywhere' } as const;
const DATA_STYLE = {
  background: 'var(--paper-3)',
  padding: '10px',
  borderRadius: 'var(--r-1)',
  fontSize: 'var(--text-2xs)',
  overflow: 'auto',
} as const;

export function AuditEntry({
  event,
  words,
  showOrganization,
}: {
  event: AuditEvent;
  words: AuditWords;
  /** Set when the list spans organizations. */
  showOrganization?: boolean;
}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const text = (key: string) => t(`insightsAudit.entry.${key}`);
  const changes = auditFieldChanges(event);
  const record = words.record(event);
  const viaSupport = event.authorization_mode === 'support_session';
  // Session lifecycle events target a visit. A history read targets the organization.
  const affectsVisit =
    event.resource_type === 'tenant_support_sessions' && event.resource_id !== event.organization_id;
  const facts: Array<[string, string | null]> = [
    ['when', fmtDateTime(event.created_at)],
    ['who', words.actor(event)],
    ['onBehalfOf', viaSupport ? event.on_behalf_of_name || event.on_behalf_of_user_id : null],
    [
      'authorization',
      event.authorization_mode ? t(`insightsAudit.authorization.${event.authorization_mode}`) : null,
    ],
    [
      'allowChanges',
      viaSupport
        ? event.allow_changes
          ? t('insightsAudit.activity.allowed')
          : t('insightsAudit.activity.readOnly')
        : null,
    ],
    ['supportSession', viaSupport ? event.support_session_id : null],
    ['app', words.app(event) || null],
    ['area', words.area(event.category)],
    ['organization', showOrganization ? event.organization_id : null],
    ['record', record === event.resource_id ? null : record],
    [affectsVisit ? 'affectedSession' : 'recordId', event.resource_id],
    ['result', words.outcome(event)],
    ['reason', event.reason],
    ['reference', event.correlation_id],
    ['number', event.seq == null ? text('notSealed') : fmtNumber(event.seq)],
    ['seal', event.hash],
  ];
  return (
    <div data-testid="audit-entry">
      <p>
        <strong>
          <bdi>{words.action(event.action, event.resource_type)}</bdi>
        </strong>
      </p>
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
                {change.hidden ? (
                  <td style={VALUE_STYLE} colSpan={2}>
                    {text('hidden')}
                  </td>
                ) : (
                  <>
                    <td style={VALUE_STYLE}>
                      <bdi>{words.value(change.from)}</bdi>
                    </td>
                    <td style={VALUE_STYLE}>
                      <bdi>{words.value(change.to)}</bdi>
                    </td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <h3 className="eyebrow" style={{ marginTop: '12px' }}>
        {text('details')}
      </h3>
      <KvGrid
        rows={facts.flatMap(([key, value]) =>
          value ? [{ key, label: text(key), value: <bdi style={VALUE_STYLE}>{value}</bdi> }] : [],
        )}
      />
      {Object.keys(event.metadata ?? {}).length > 0 ? (
        <>
          <h3 className="eyebrow" style={{ marginTop: '12px' }}>
            {text('more')}
          </h3>
          {/* A scrolling block needs keyboard focus. */}
          <pre className="mono" dir="ltr" tabIndex={0} aria-label={text('more')} style={DATA_STYLE}>
            {prettyOperatorJson(event.metadata)}
          </pre>
        </>
      ) : null}
    </div>
  );
}
