import { describe, expect, it } from 'vitest';
import { normalizeUpgradeNoticeDashboard } from './upgrade-notice-contract';

describe('upgrade notice read model contract', () => {
  it('rejects malformed rows at the trust boundary and derives the count', () => {
    const result = normalizeUpgradeNoticeDashboard({
      total: 99,
      records: [
        {
          notice_type: 'workflow_runs',
          record_id: 'r1',
          reason: 'workflow_template_changed',
          affected_record: { id: 'r1' },
          remediation_status: 'open',
        },
        { notice_type: 'unknown', record_id: 'r2', remediation_status: 'open' },
        null,
      ],
    });
    expect(result).toEqual({
      total: 1,
      records: [
        expect.objectContaining({
          notice_type: 'workflow_runs',
          record_id: 'r1',
          acknowledged_at: null,
          acknowledged: false,
        }),
      ],
    });
  });
});
