import type { AuditEvent } from './data-source/insights';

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
  ] as const;
  // The mark at the start makes Excel read Arabic correctly.
  return `\uFEFF${[columns.join(','), ...rows.map((row) => columns.map((key) => csvCell(row[key])).join(','))].join('\r\n')}`;
}
