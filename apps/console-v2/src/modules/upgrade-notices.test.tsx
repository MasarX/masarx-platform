import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { renderWithProviders } from '@/test/render';
import { UpgradeNoticesPanel } from './upgrade-notices';

const row = {
  notice_type: 'workflow_runs' as const,
  record_id: '11111111-1111-4111-8111-111111111111',
  reason: 'workflow_template_changed',
  affected_record: { id: '11111111-1111-4111-8111-111111111111' },
  remediation_status: 'open' as const,
  acknowledged_at: null,
  acknowledged: false,
};

afterEach(() => vi.restoreAllMocks());
beforeAll(() => {
  if (!globalThis.localStorage) {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        clear: () => values.clear(),
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
  }
});

describe('UpgradeNoticesPanel', () => {
  it('drills into an affected record and persists remediation status', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'read_upgrade_notice_dashboard_v1').mockResolvedValue({ total: 1, records: [row] });
    const save = vi.spyOn(api, 'acknowledge_upgrade_notice_v1').mockResolvedValue({ ok: true });
    renderWithProviders(<UpgradeNoticesPanel />, { capabilities: ['all'], locale: 'en' });

    const id = await screen.findByText(row.record_id);
    await user.click(id);
    expect(screen.getByRole('region', { name: 'Workflow run' })).toHaveTextContent(
      'older workflow definition',
    );
    await user.click(screen.getByRole('button', { name: 'Acknowledge' }));
    expect(save.mock.calls[0]?.[0]).toEqual({
      notice_type: 'workflow_runs',
      record_id: row.record_id,
      remediation_status: 'in_progress',
    });
  });

  it('keeps the panel accessible in Arabic RTL', async () => {
    vi.spyOn(api, 'read_upgrade_notice_dashboard_v1').mockResolvedValue({ total: 0, records: [] });
    renderWithProviders(<UpgradeNoticesPanel />, { capabilities: ['all'], locale: 'ar' });
    expect(await screen.findByRole('heading', { name: 'إشعارات الترقية' })).toBeInTheDocument();
    expect(document.documentElement.dir).toBe('rtl');
  });
});
