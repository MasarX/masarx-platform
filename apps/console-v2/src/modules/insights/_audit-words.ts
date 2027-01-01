// _audit-words.ts: plain words for an audit trail entry, and its CSV form.
import { useMemo } from 'react';
import type { AuditEvent } from '@/lib/api';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n } from '@/lib/i18n';
import { appName, eventName, fieldName, resourceName, settingName } from './_names';
import { useSettingValueText } from './_setting-value';

const VERBS: Record<string, string> = { created: 'added', updated: 'changed', deleted: 'deleted' };
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const MASKED = '[REDACTED]';

export interface AuditFieldChange {
  field: string;
  /** The value stays private; only the fact that it changed is recorded. */
  hidden: boolean;
  from: unknown;
  to: unknown;
}

export function auditFieldChanges(event: AuditEvent): AuditFieldChange[] {
  return Object.entries(event.changes ?? {}).map(([field, change]) => {
    const pair = change && typeof change === 'object' ? (change as Record<string, unknown>) : {};
    const known = 'from' in pair || 'to' in pair;
    return {
      field,
      hidden: !known || pair.from === MASKED || pair.to === MASKED,
      from: pair.from,
      to: pair.to,
    };
  });
}

/** `personName` gives a name for a user id, or null; see `usePersonName`. */
export function useAuditWords(personName: (userId: unknown) => string | null) {
  const { t, locale, fmtDateTime } = useI18n();
  const settingValueText = useSettingValueText();
  return useMemo(() => {
    const action = (code: string, resourceType?: string): string => {
      const known = catalogLabel(t, 'insightsAudit.event', code);
      if (known) return known;
      const rest = code.slice(code.indexOf('.') + 1);
      const cut =
        resourceType && rest.startsWith(`${resourceType}_`) ? resourceType.length : rest.lastIndexOf('_');
      if (cut < 1) return eventName(rest, t, locale);
      const [resource, done] = [rest.slice(0, cut), rest.slice(cut + 1)];
      const verb = VERBS[done];
      return verb
        ? fill(t(`insightsAudit.change.${verb}`), { resource: resourceName(resource, t, locale) })
        : eventName(`${resource}.${done}`, t, locale);
    };
    const area = (code: string): string =>
      catalogLabel(t, 'insightsAudit.area', code) ?? humanizeToken(code, code);
    const actor = (event: AuditEvent): string =>
      event.actor_name ??
      ((event.actor_type === 'user' || event.actor_type === 'platform') && event.actor_user_id
        ? (personName(event.actor_user_id) ?? event.actor_user_id)
        : t(`insightsAudit.actorType.${event.actor_type}`));
    const record = (event: AuditEvent): string => {
      if (event.resource_type === 'setting' && event.resource_label)
        return settingName(event.resource_label, t, locale);
      return event.resource_label ?? personName(event.resource_id) ?? event.resource_id ?? '';
    };
    const app = (event: AuditEvent): string => {
      const code = event.source_app ?? '';
      if (!code || code.startsWith('supabase-')) return '';
      return appName(code.startsWith('fieldops') ? 'fieldops' : code.replace(/-/g, '_'), t);
    };
    const value = (raw: unknown): string => {
      if (raw == null || raw === '') return t('insightsAudit.change.notSet');
      if (typeof raw === 'string' && ISO_TIME.test(raw)) return fmtDateTime(raw);
      return personName(raw) ?? settingValueText(raw) ?? t('insightsAudit.change.notSet');
    };
    const outcome = (event: AuditEvent): string => t(`insightsAudit.outcome.${event.outcome}`);
    return {
      action,
      area,
      actor,
      record,
      app,
      value,
      outcome,
      field: (name: string) => fieldName(name, t, locale),
    };
  }, [t, locale, fmtDateTime, settingValueText, personName]);
}

export type AuditWords = ReturnType<typeof useAuditWords>;

/** Quotes a cell, and stops a spreadsheet from running a value that looks like a formula. */
function csvCell(value: unknown): string {
  const text = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replace(/"/g, '""')}"`;
}

/** Codes stay as stored, so a file reads the same in both languages. The hash lets a reader check it later. */
export function auditCsv(rows: AuditEvent[]): string {
  const columns = [
    'created_at',
    'category',
    'action',
    'outcome',
    'actor_type',
    'actor_user_id',
    'actor_name',
    'source_app',
    'resource_type',
    'resource_id',
    'resource_label',
    'reason',
    'changes',
    'metadata',
    'correlation_id',
    'organization_id',
    'id',
    'seq',
    'hash',
    'on_behalf_of_user_id',
    'on_behalf_of_name',
    'support_session_id',
    'authorization_mode',
    'allow_changes',
  ] as const;
  // The mark at the start makes Excel read Arabic correctly.
  return `\uFEFF${[columns.join(','), ...rows.map((row) => columns.map((key) => csvCell(row[key])).join(','))].join('\r\n')}`;
}
