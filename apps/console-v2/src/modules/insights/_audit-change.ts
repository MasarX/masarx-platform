// _audit-change.ts: says in plain words what one audit row changed.
import { useMemo } from 'react';
import { useI18n } from '@/lib/i18n';
import { fill } from '@/lib/i18n-catalog';
import { redactJsonForOperator } from '@/lib/operator-redaction';
import { fieldName, resourceName } from './_names';
import { useSettingValueText } from './_setting-value';

export interface AuditChangeSource {
  table_name?: string;
  op?: string;
  row_old?: unknown;
  row_new?: unknown;
}

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

const NEW_ROW = 'INSERT';
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const MAX_NAMED_FIELDS = 3;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The fields that differ between the old and new values. The comparison uses the
 * stored values; the result is redacted, so a changed secret still shows as changed.
 */
export function fieldChanges(row: AuditChangeSource): FieldChange[] {
  const before = record(row.row_old);
  const after = record(row.row_new);
  const safeBefore = record(redactJsonForOperator(before));
  const safeAfter = record(redactJsonForOperator(after));
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null),
  );
  // Every update moves `updated_at`; name it only when nothing else changed.
  const fields = changed.length > 1 ? changed.filter((field) => field !== 'updated_at') : changed;
  return fields.map((field) => ({ field, before: safeBefore[field], after: safeAfter[field] }));
}

export interface AuditChangeWords {
  /** One line, such as "Service type: standard to express". */
  summary: (row: AuditChangeSource) => string;
  value: (value: unknown) => string;
  field: (field: string) => string;
}

/** Words for audit rows in the active language; `personName` turns a user id into a name. */
export function useAuditChangeWords(personName: (userId: unknown) => string | null): AuditChangeWords {
  const { t, tCount, locale, fmtDateTime, fmtList } = useI18n();
  const settingValueText = useSettingValueText();
  return useMemo(() => {
    const field = (name: string) => fieldName(name, t, locale);
    const value = (raw: unknown): string => {
      if (raw == null || raw === '') return t('insightsAudit.change.notSet');
      if (typeof raw === 'string') {
        return personName(raw) ?? (ISO_TIME.test(raw) ? fmtDateTime(raw) : raw);
      }
      return settingValueText(raw) ?? t('insightsAudit.change.notSet');
    };
    const summary = (row: AuditChangeSource): string => {
      const resource = resourceName(row.table_name, t, locale);
      const op = String(row.op ?? '');
      if (op !== 'UPDATE') {
        const key =
          op === NEW_ROW ? 'added' : op === 'DELETE' ? 'deleted' : op === 'TRUNCATE' ? 'cleared' : 'changed';
        return fill(t(`insightsAudit.change.${key}`), { resource });
      }
      const changes = fieldChanges(row);
      const [first] = changes;
      if (!first) return fill(t('insightsAudit.change.changed'), { resource });
      if (changes.length === 1) {
        const isObject = [first.before, first.after].some(
          (side) => side !== null && typeof side === 'object',
        );
        return isObject
          ? fill(t('insightsAudit.change.fieldChanged'), { field: field(first.field) })
          : fill(t('insightsAudit.change.fromTo'), {
              field: field(first.field),
              before: value(first.before),
              after: value(first.after),
            });
      }
      return fill(tCount('insightsAudit.change.fields', changes.length), {
        fields: fmtList(changes.slice(0, MAX_NAMED_FIELDS).map((change) => field(change.field))),
      });
    };
    return { summary, value, field };
  }, [t, tCount, locale, fmtDateTime, fmtList, settingValueText, personName]);
}
