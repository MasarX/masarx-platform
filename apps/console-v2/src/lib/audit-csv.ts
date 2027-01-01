import { toCsvRow } from '@masarx/ui/csv';
import type { AuditEvent } from './data-source/insights';

const header =
  'created_at,category,action,outcome,actor_type,actor_user_id,actor_name,source_app,' +
  'resource_type,resource_id,resource_label,reason,changes,metadata,correlation_id,organization_id,id,seq,hash';
const columns = header.split(',');

export function auditCsv(rows: AuditEvent[]): string {
  const lines = rows.map((row) =>
    toCsvRow(
      columns.map((key) => {
        const value = row[key];
        return value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
      }),
    ),
  );
  // The mark at the start makes Excel read Arabic correctly.
  return `\uFEFF${[header, ...lines].join('\r\n')}`;
}
