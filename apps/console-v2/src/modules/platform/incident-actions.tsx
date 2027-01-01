import { useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { CAP } from '@/lib/capabilities';
import { useIdentity } from '@/lib/identity';
import { useI18n } from '@/lib/i18n';
import { useRecordIncident } from '@/lib/queries';
import { SEED_MODE_ENABLED } from '@/lib/seed-loader';
import type { IncidentCommand } from '@/lib/data-source/platform';

type Row = Record<string, unknown>;
type Input = Omit<IncidentCommand, 'p_request_id'>;
const nextPhase = { open: 'investigating', investigating: 'mitigated', mitigated: 'resolved' } as const;

function useIncidentAction() {
  const { t } = useI18n();
  const { isTenantUser, isPlatformUser, supportSession, hasCapability } = useIdentity();
  const mutation = useRecordIncident();
  const attempt = useRef<{ input: string; key: string } | null>(null);
  const label = (key: string) => t('platformAlerts.alertOperations.workflow.' + key);
  const run = (command: Input, onDone?: (id: string) => void) => {
    const input = JSON.stringify(command);
    if (attempt.current?.input !== input) attempt.current = { input, key: crypto.randomUUID() };
    mutation.mutate(
      { ...command, p_request_id: attempt.current.key },
      {
        onSuccess(id) {
          attempt.current = null;
          onDone?.(id);
        },
      },
    );
  };
  return {
    allowed:
      hasCapability(CAP.ALERTS_WRITE) &&
      hasCapability(CAP.ALERTS_READ) &&
      (isTenantUser() || !!supportSession || (SEED_MODE_ENABLED && isPlatformUser())),
    label,
    run,
    busy: mutation.isPending,
    error: mutation.isError && (
      <p role="alert" className="tenant-error">
        {label('failed')}
      </p>
    ),
  };
}

export function OpenIncident({ alertId, onOpen }: { alertId: string; onOpen: (id: string) => void }) {
  const { allowed, label, run, busy, error } = useIncidentAction();
  if (!allowed) return null;
  return (
    <>
      <Button
        label={label('open')}
        disabled={busy}
        capability={CAP.ALERTS_WRITE}
        onClick={() => run({ p_action: 'open', p_alert_id: alertId }, onOpen)}
      />
      {error}
    </>
  );
}

export function IncidentActions({
  incident,
  alerts,
  report,
}: {
  incident: Row;
  alerts: Row[];
  report?: Row;
}) {
  const { allowed, label, run, busy, error } = useIncidentAction();
  const [alertId, setAlertId] = useState('');
  const [note, setNote] = useState('');
  const saved = {
    summary: String(report?.summary ?? ''),
    cause: String(report?.root_cause ?? ''),
    action: String(Array.isArray(report?.corrective_actions) ? report.corrective_actions.join('\n') : ''),
  };
  const revision = report?.updated_at ? String(report.updated_at) : undefined;
  const [edit, setEdit] = useState<(typeof saved & { revision?: string }) | null>(null);
  const draft = edit ?? saved;
  if (!allowed || incident.status === 'closed') return null;
  const p_incident_id = String(incident.id);
  const button = (command: Omit<Input, 'p_incident_id'>, disabled: boolean, done?: () => void) => (
    <Button
      label={label(command.p_action)}
      disabled={disabled || busy}
      capability={CAP.ALERTS_WRITE}
      kind={['note', 'link', 'draft'].includes(command.p_action) ? 'ghost' : 'primary'}
      onClick={() => run({ ...command, p_incident_id }, done)}
    />
  );

  if (incident.status === 'resolved') {
    const fields = ['summary', 'cause', 'action'] as const;
    const dirty = fields.some((key) => saved[key] !== draft[key].trim());
    const p_revision = edit ? edit.revision : revision;
    const stale = p_revision !== revision;
    return (
      <div aria-busy={busy}>
        {fields.map((key) => (
          <label className="field" key={key}>
            <span className="field__label">{label(key)}</span>
            <textarea
              rows={2}
              maxLength={2000}
              value={draft[key]}
              disabled={busy}
              dir="auto"
              onChange={(e) => setEdit({ ...draft, revision: p_revision, [key]: e.target.value })}
            />
          </label>
        ))}
        <div className="tenant-actions">
          {button(
            {
              p_action: 'draft',
              p_revision,
              p_summary: draft.summary.trim(),
              p_root_cause: draft.cause.trim(),
              p_corrective_action: draft.action.trim(),
            },
            stale || !dirty || !draft.summary.trim(),
            () => setEdit(null),
          )}
          {button(
            { p_action: 'published', p_revision },
            stale || dirty || !p_revision || fields.some((key) => !saved[key].trim()),
          )}
        </div>
        {stale && !busy && (
          <div role="alert">
            {label('changed')} <Button label={label('reload')} onClick={() => setEdit(null)} />
          </div>
        )}
        {!stale && error}
      </div>
    );
  }

  const next = nextPhase[incident.status as keyof typeof nextPhase];
  if (!next) return null;
  const update = (p_action: typeof next | 'note') =>
    button({ p_action, p_summary: note.trim() }, !note.trim(), () => setNote(''));
  return (
    <div aria-busy={busy}>
      {alerts.length > 0 && (
        <div className="tenant-actions">
          <label className="field" style={{ minWidth: 0, maxWidth: '100%' }}>
            <span className="field__label">{label('choose')}</span>
            <select disabled={busy} value={alertId} onChange={(e) => setAlertId(e.target.value)}>
              <option value="">—</option>
              {alerts.map((alert) => (
                <option key={String(alert.id)} value={String(alert.id)} dir="auto">
                  {String(alert.message ?? alert.alert_type)} · {String(alert.id)}
                </option>
              ))}
            </select>
          </label>
          {button({ p_action: 'link', p_alert_id: alertId }, !alerts.some((row) => row.id === alertId), () =>
            setAlertId(''),
          )}
        </div>
      )}
      <label className="field">
        <span className="field__label">{label(next === 'resolved' ? 'resolution' : 'update')}</span>
        <textarea
          rows={2}
          maxLength={2000}
          value={note}
          disabled={busy}
          dir="auto"
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <div className="tenant-actions">
        {update('note')}
        {update(next)}
      </div>
      {error}
    </div>
  );
}
