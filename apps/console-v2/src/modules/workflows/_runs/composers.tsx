// The trigger and schedule forms on Run history. They open in a dialog, so runs.tsx loads them on demand.
import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { CAP } from '@/lib/capabilities';
import { fill } from '@/lib/i18n';
import { normalizeWorkflowRunTriggerStatus, useWorkflowRunsT } from './run-parts';
import { isWorkflowPermissionError } from '../_shared/permission-error';

interface TemplateChoice {
  id: string;
  name: string;
}

// W11-6 (CLAIM-WORKFLOWS-DEFERRED) — workflow_run_triggers row shape.
// Mirrors public.workflow_run_triggers from
// supabase/migrations/202601281600_workflow_run_triggers.sql:14.
export interface WorkflowRunTrigger extends Record<string, unknown> {
  id: string;
  source_workflow_template_id: string;
  source_template_name?: string; // SSOT: projection — workflow_templates.name via join
  target_workflow_template_id: string;
  target_template_name?: string; // SSOT: projection — workflow_templates.name via join
  source_statuses: string[];
  scope_type: string;
  scope_id: string;
  enabled: boolean;
  deleted_at?: string | null;
  last_scanned_completed_at?: string | null;
  context_patch?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  notes?: string;
}

export type ScheduleTypeOption = {
  value: string;
  label: string;
  rank?: number;
  metadata?: Record<string, unknown>;
};

export type WorkflowStatusOption = {
  value: string;
  label: string;
  rank?: number;
  tone?: string;
  metadata?: Record<string, unknown>;
};

function defaultWorkflowScheduleTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function parseJsonObjectInput(value: string, message: string): Record<string, unknown> {
  const trimmed = value.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(message);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(message);
  }
  return parsed as Record<string, unknown>;
}

function defaultWorkflowRunTriggerStatuses(statusOptions: WorkflowStatusOption[]): string[] {
  const defaultRows = statusOptions.filter((row) => {
    const metadata = row.metadata ?? {};
    return metadata.allows_abort === false && metadata.is_failed === false && row.tone === 'good';
  });
  return defaultRows[0]?.value ? [defaultRows[0].value] : [];
}

function workflowRunTriggerStatusesForSubmit(
  statuses: string[],
  statusOptions: WorkflowStatusOption[],
): string[] {
  const allowed = new Set(statusOptions.map((option) => normalizeWorkflowRunTriggerStatus(option.value)));
  const normalized = statuses
    .map((status) => normalizeWorkflowRunTriggerStatus(status))
    .filter((status) => status.length > 0 && allowed.has(status));
  return [...new Set(normalized)];
}

function workflowRunTriggerStatusKey(statuses: string[]): string {
  return [...new Set(statuses.map((status) => normalizeWorkflowRunTriggerStatus(status)).filter(Boolean))]
    .sort()
    .join('\u0000');
}

function workflowRunTriggerBindingExists(
  triggers: WorkflowRunTrigger[],
  sourceTemplateId: string,
  targetTemplateId: string,
  sourceStatuses: string[],
  ignoreTriggerId?: string | null,
): boolean {
  const sourceKey = workflowRunTriggerStatusKey(sourceStatuses);
  return triggers.some((trigger) => {
    if (ignoreTriggerId && trigger.id === ignoreTriggerId) return false;
    const triggerStatuses = Array.isArray(trigger.source_statuses)
      ? trigger.source_statuses.map((status) => String(status))
      : [];
    return (
      trigger.source_workflow_template_id === sourceTemplateId &&
      trigger.target_workflow_template_id === targetTemplateId &&
      workflowRunTriggerStatusKey(triggerStatuses) === sourceKey
    );
  });
}

export function WorkflowRunTriggerComposer({
  templates,
  statusOptions,
  existingTriggers,
  initialTrigger,
  submitLabel,
  onCancel,
  onSubmit,
}: {
  templates: TemplateChoice[];
  statusOptions: WorkflowStatusOption[];
  existingTriggers: WorkflowRunTrigger[];
  initialTrigger?: WorkflowRunTrigger | null;
  submitLabel?: string;
  onCancel: () => void;
  onSubmit: (args: {
    source_workflow_template_id: string;
    target_workflow_template_id: string;
    source_statuses: string[] | null;
    context_patch: Record<string, unknown>;
    enabled: boolean;
    notes: string | null;
  }) => Promise<void>;
}) {
  const t = useWorkflowRunsT();
  const [sourceTemplateId, setSourceTemplateId] = useState(
    initialTrigger?.source_workflow_template_id ?? templates[0]?.id ?? '',
  );
  const [targetTemplateId, setTargetTemplateId] = useState(
    initialTrigger?.target_workflow_template_id ??
      templates.find(
        (template) => template.id !== (initialTrigger?.source_workflow_template_id ?? templates[0]?.id),
      )?.id ??
      '',
  );
  const [sourceStatuses, setSourceStatuses] = useState<string[]>(() =>
    Array.isArray(initialTrigger?.source_statuses) && initialTrigger.source_statuses.length > 0
      ? initialTrigger.source_statuses.map((status) => normalizeWorkflowRunTriggerStatus(String(status)))
      : defaultWorkflowRunTriggerStatuses(statusOptions),
  );
  const [contextPatch, setContextPatch] = useState(() =>
    JSON.stringify(initialTrigger?.context_patch ?? {}, null, 2),
  );
  const [notes, setNotes] = useState(initialTrigger?.notes ?? '');
  const [enabled, setEnabled] = useState(initialTrigger?.enabled ?? true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (targetTemplateId && targetTemplateId !== sourceTemplateId) return;
    setTargetTemplateId(templates.find((template) => template.id !== sourceTemplateId)?.id ?? '');
  }, [sourceTemplateId, targetTemplateId, templates]);

  function toggleStatus(status: string, checked: boolean) {
    setSourceStatuses((current) =>
      checked ? [...new Set([...current, status])] : current.filter((value) => value !== status),
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    try {
      if (templates.length < 2) throw new Error(t('composerErrors.twoTemplates'));
      if (!sourceTemplateId) throw new Error(t('composerErrors.source'));
      if (!targetTemplateId) throw new Error(t('composerErrors.target'));
      if (sourceTemplateId === targetTemplateId) throw new Error(t('composerErrors.sameTemplate'));
      const statusesForSubmit = workflowRunTriggerStatusesForSubmit(sourceStatuses, statusOptions);
      if (statusesForSubmit.length === 0) throw new Error(t('composerErrors.status'));
      if (
        workflowRunTriggerBindingExists(
          existingTriggers,
          sourceTemplateId,
          targetTemplateId,
          statusesForSubmit,
          initialTrigger?.id ?? null,
        )
      ) {
        throw new Error(t('composerErrors.exists'));
      }
      const parsedContext = parseJsonObjectInput(contextPatch, t('composerErrors.json'));
      setSubmitting(true);
      await onSubmit({
        source_workflow_template_id: sourceTemplateId,
        target_workflow_template_id: targetTemplateId,
        source_statuses: statusesForSubmit,
        context_patch: parsedContext,
        enabled,
        notes: notes.trim() || null,
      });
    } catch (err) {
      setError(
        isWorkflowPermissionError(err)
          ? t('runsModule.permissionMissing')
          : ((err as Error)?.message ?? t('workflowRunTriggerComposer.workflowTriggerCouldNot')),
      );
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} style={{ display: 'grid', gap: '12px' }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '140px 1fr',
          gap: '10px',
          alignItems: 'center',
          padding: '0 4px',
        }}
      >
        <label className="mono" htmlFor="workflow-run-trigger-source">
          {t('workflowRunTriggerComposer.sourceTemplate')}
        </label>
        <select
          id="workflow-run-trigger-source"
          className="dt-inline-input"
          value={sourceTemplateId}
          onChange={(event) => setSourceTemplateId(event.target.value)}
          aria-label={t('workflowRunTriggerComposer.sourceWorkflowTemplate')}
        >
          {templates.map((template) => (
            <option key={template.id} value={template.id}>
              {template.name}
            </option>
          ))}
        </select>
        <label className="mono" htmlFor="workflow-run-trigger-target">
          {t('workflowRunTriggerComposer.targetTemplate')}
        </label>
        <select
          id="workflow-run-trigger-target"
          className="dt-inline-input"
          value={targetTemplateId}
          onChange={(event) => setTargetTemplateId(event.target.value)}
          aria-label={t('workflowRunTriggerComposer.targetWorkflowTemplate')}
        >
          {templates
            .filter((template) => template.id !== sourceTemplateId)
            .map((template) => (
              <option key={template.id} value={template.id}>
                {template.name}
              </option>
            ))}
        </select>
      </div>
      <fieldset
        style={{
          border: '1px solid var(--line)',
          borderRadius: '8px',
          padding: '10px',
          display: 'flex',
          gap: '8px',
          flexWrap: 'wrap',
        }}
      >
        <legend className="mono" style={{ padding: '0 4px' }}>
          {t('workflowRunTriggerComposer.sourceStatus')}
        </legend>
        {statusOptions.map((option) => (
          <label key={option.value} className="chip chip--xs" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={sourceStatuses.includes(option.value)}
              onChange={(event) => toggleStatus(option.value, event.target.checked)}
              aria-label={fill(t('workflowRunTriggerComposer.triggerOn'), { label: String(option.label) })}
            />{' '}
            {option.label}
          </label>
        ))}
      </fieldset>
      <label className="mono" htmlFor="workflow-run-trigger-context" style={{ padding: '0 4px' }}>
        {t('workflowRunTriggerComposer.contextPatch')}
      </label>
      <textarea
        dir="ltr"
        id="workflow-run-trigger-context"
        className="dt-inline-input mono"
        rows={4}
        value={contextPatch}
        onChange={(event) => setContextPatch(event.target.value)}
        aria-label={t('workflowRunTriggerComposer.triggerContextPatchJson')}
      />
      <label className="mono" htmlFor="workflow-run-trigger-notes" style={{ padding: '0 4px' }}>
        {t('workflowRunTriggerComposer.notes')}
      </label>
      <input
        id="workflow-run-trigger-notes"
        className="dt-inline-input"
        value={notes}
        onChange={(event) => setNotes(event.target.value)}
        aria-label={t('workflowRunTriggerComposer.triggerNotes')}
      />
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '0 4px' }}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
          aria-label={t('workflowRunTriggerComposer.triggerEnabled')}
        />
        <span>{t('workflowRunTriggerComposer.enabled')}</span>
      </label>
      {error ? (
        <div role="alert" className="state__hint" style={{ color: 'var(--danger)' }}>
          {error}
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
        <Button
          label={t('workflowRunTriggerComposer.cancel')}
          kind="ghost"
          onClick={onCancel}
          disabled={submitting}
        />
        <Button
          label={submitLabel ?? t('workflowRunTriggerComposer.create')}
          iconName="plus"
          kind="primary"
          capability={CAP.WORKFLOWS_WRITE}
          type="submit"
          disabled={submitting || templates.length < 2}
        />
      </div>
    </form>
  );
}

export function WorkflowScheduleComposer({
  templates,
  scheduleTypeOptions,
  onCancel,
  onSubmit,
}: {
  templates: TemplateChoice[];
  scheduleTypeOptions: ScheduleTypeOption[];
  onCancel: () => void;
  onSubmit: (args: {
    workflow_template_id: string;
    schedule: Record<string, unknown>;
    context_patch: Record<string, unknown>;
    enabled: boolean;
    notes: string | null;
  }) => Promise<void>;
}) {
  const t = useWorkflowRunsT();
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [scheduleType, setScheduleType] = useState(scheduleTypeOptions[0]?.value ?? '');
  const [intervalSeconds, setIntervalSeconds] = useState('3600');
  const [atTime, setAtTime] = useState('04:00');
  const [timezone, setTimezone] = useState(defaultWorkflowScheduleTimezone());
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([1]);
  const [contextPatch, setContextPatch] = useState('{}');
  const [notes, setNotes] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    try {
      if (!templateId) throw new Error(t('composerErrors.template'));
      if (!scheduleType) throw new Error(t('composerErrors.scheduleType'));
      let schedule: Record<string, unknown>;
      if (scheduleType === 'interval') {
        const parsed = Number(intervalSeconds);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(t('composerErrors.interval'));
        }
        schedule = { type: scheduleType, interval_seconds: Math.floor(parsed) };
      } else if (scheduleType === 'daily') {
        if (!/^\d{2}:\d{2}$/.test(atTime)) throw new Error(t('composerErrors.time'));
        schedule = { type: scheduleType, at_time: atTime, timezone };
      } else if (scheduleType === 'weekly') {
        if (!/^\d{2}:\d{2}$/.test(atTime)) throw new Error(t('composerErrors.time'));
        if (daysOfWeek.length === 0) throw new Error(t('composerErrors.day'));
        schedule = { type: scheduleType, at_time: atTime, timezone, days_of_week: daysOfWeek };
      } else {
        throw new Error(t('composerErrors.unsupported'));
      }
      const parsedContext = parseJsonObjectInput(contextPatch, t('composerErrors.json'));
      setSubmitting(true);
      await onSubmit({
        workflow_template_id: templateId,
        schedule,
        context_patch: parsedContext,
        enabled,
        notes: notes.trim() || null,
      });
    } catch (err) {
      setError(
        isWorkflowPermissionError(err)
          ? t('runsModule.permissionMissing')
          : ((err as Error)?.message ?? t('workflowScheduleComposer.scheduleCouldNotBe')),
      );
      setSubmitting(false);
    }
  }

  const dayOptions = [
    { value: 0, label: t('workflowScheduleComposer.sun') },
    { value: 1, label: t('workflowScheduleComposer.mon') },
    { value: 2, label: t('workflowScheduleComposer.tue') },
    { value: 3, label: t('workflowScheduleComposer.wed') },
    { value: 4, label: t('workflowScheduleComposer.thu') },
    { value: 5, label: t('workflowScheduleComposer.fri') },
    { value: 6, label: t('workflowScheduleComposer.sat') },
  ];

  return (
    <form onSubmit={handleSubmit} style={{ display: 'grid', gap: '12px' }}>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '140px 1fr',
          gap: '10px',
          alignItems: 'center',
          padding: '0 4px',
        }}
      >
        <label className="mono" htmlFor="workflow-schedule-template">
          {t('workflowScheduleComposer.template')}
        </label>
        <select
          id="workflow-schedule-template"
          className="dt-inline-input"
          value={templateId}
          onChange={(event) => setTemplateId(event.target.value)}
          aria-label={t('workflowScheduleComposer.workflowTemplate')}
        >
          {templates.map((template) => (
            <option key={template.id} value={template.id}>
              {template.name}
            </option>
          ))}
        </select>
        <label className="mono" htmlFor="workflow-schedule-type">
          {t('workflowScheduleComposer.scheduleType')}
        </label>
        <select
          id="workflow-schedule-type"
          className="dt-inline-input"
          value={scheduleType}
          onChange={(event) => setScheduleType(event.target.value)}
          aria-label={t('workflowScheduleComposer.scheduleType')}
        >
          {scheduleTypeOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {scheduleType === 'interval' ? (
          <>
            <label className="mono" htmlFor="workflow-schedule-interval">
              {t('workflowScheduleComposer.everySeconds')}
            </label>
            <input
              id="workflow-schedule-interval"
              className="dt-inline-input"
              type="number"
              min={1}
              value={intervalSeconds}
              onChange={(event) => setIntervalSeconds(event.target.value)}
              aria-label={t('workflowScheduleComposer.intervalSeconds')}
            />
          </>
        ) : null}
        {scheduleType === 'daily' || scheduleType === 'weekly' ? (
          <>
            <label className="mono" htmlFor="workflow-schedule-at-time">
              {t('workflowScheduleComposer.runTime')}
            </label>
            <input
              id="workflow-schedule-at-time"
              className="dt-inline-input"
              type="time"
              value={atTime}
              onChange={(event) => setAtTime(event.target.value)}
              aria-label={t('workflowScheduleComposer.runTime')}
            />
            <label className="mono" htmlFor="workflow-schedule-timezone">
              {t('workflowScheduleComposer.timezone')}
            </label>
            <input
              id="workflow-schedule-timezone"
              className="dt-inline-input mono"
              type="text"
              value={timezone}
              onChange={(event) => setTimezone(event.target.value)}
              aria-label={t('workflowScheduleComposer.timezone')}
            />
          </>
        ) : null}
      </div>
      {scheduleType === 'weekly' ? (
        <div
          style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', padding: '0 4px' }}
          aria-label={t('workflowScheduleComposer.daysOfWeek')}
        >
          {dayOptions.map((day) => (
            <label key={day.value} className="chip chip--xs" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={daysOfWeek.includes(day.value)}
                onChange={(event) => {
                  setDaysOfWeek((current) =>
                    event.target.checked
                      ? [...new Set([...current, day.value])].sort()
                      : current.filter((value) => value !== day.value),
                  );
                }}
                aria-label={fill(t('workflowScheduleComposer.runOn'), { label: String(day.label) })}
              />{' '}
              {day.label}
            </label>
          ))}
        </div>
      ) : null}
      <label className="mono" htmlFor="workflow-schedule-context" style={{ padding: '0 4px' }}>
        {t('workflowScheduleComposer.contextPatch')}
      </label>
      <textarea
        dir="ltr"
        id="workflow-schedule-context"
        className="dt-inline-input mono"
        rows={4}
        value={contextPatch}
        onChange={(event) => setContextPatch(event.target.value)}
        aria-label={t('workflowScheduleComposer.contextPatchJson')}
      />
      <label className="mono" htmlFor="workflow-schedule-notes" style={{ padding: '0 4px' }}>
        {t('workflowScheduleComposer.notes')}
      </label>
      <input
        id="workflow-schedule-notes"
        className="dt-inline-input"
        value={notes}
        onChange={(event) => setNotes(event.target.value)}
        aria-label={t('workflowScheduleComposer.scheduleNotes')}
      />
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '0 4px' }}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
          aria-label={t('workflowScheduleComposer.enabled')}
        />
        <span>{t('workflowScheduleComposer.enabled')}</span>
      </label>
      {error ? (
        <div role="alert" className="state__hint" style={{ color: 'var(--danger)' }}>
          {error}
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
        <Button
          label={t('workflowScheduleComposer.cancel')}
          kind="ghost"
          onClick={onCancel}
          disabled={submitting}
        />
        <Button
          label={t('workflowScheduleComposer.createSchedule')}
          iconName="plus"
          kind="primary"
          capability={CAP.WORKFLOWS_WRITE}
          type="submit"
          disabled={submitting || templates.length === 0 || scheduleTypeOptions.length === 0}
        />
      </div>
    </form>
  );
}
