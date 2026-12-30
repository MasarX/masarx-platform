export type UpgradeNoticeType = 'workflow_runs' | 'label_templates';
export type UpgradeNoticeStatus = 'open' | 'in_progress' | 'resolved';

export interface UpgradeNoticeRecord {
  notice_type: UpgradeNoticeType;
  record_id: string;
  reason: string;
  affected_record: Record<string, unknown>;
  remediation_status: UpgradeNoticeStatus;
  acknowledged_at: string | null;
  acknowledged: boolean;
}

export interface UpgradeNoticeDashboard {
  total: number;
  records: UpgradeNoticeRecord[];
}

const TYPES = new Set<UpgradeNoticeType>(['workflow_runs', 'label_templates']);
const STATUSES = new Set<UpgradeNoticeStatus>(['open', 'in_progress', 'resolved']);

export function normalizeUpgradeNoticeDashboard(value: unknown): UpgradeNoticeDashboard {
  const input = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const records = Array.isArray(input.records)
    ? input.records.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const row = entry as Record<string, unknown>;
        const type = row.notice_type;
        const status = row.remediation_status;
        if (
          !TYPES.has(type as UpgradeNoticeType) ||
          !STATUSES.has(status as UpgradeNoticeStatus) ||
          typeof row.record_id !== 'string'
        )
          return [];
        return [
          {
            notice_type: type as UpgradeNoticeType,
            record_id: row.record_id,
            reason: typeof row.reason === 'string' ? row.reason : 'unknown',
            affected_record:
              row.affected_record && typeof row.affected_record === 'object'
                ? (row.affected_record as Record<string, unknown>)
                : {},
            remediation_status: status as UpgradeNoticeStatus,
            acknowledged_at: typeof row.acknowledged_at === 'string' ? row.acknowledged_at : null,
            acknowledged: row.acknowledged === true,
          },
        ];
      })
    : [];
  return { total: records.length, records };
}
