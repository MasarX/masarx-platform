// labels-values-catalog.test.tsx: Labels names print request, target and picker statuses and item counts from the catalog in English and Arabic (issue #1613).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { LabelsModule } from '@/modules/platform/labels';
import * as api from '@/lib/api';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-labels';
import en from '@/lib/seed-raw/i18n/areas/en/platform-labels';

const REAL_GET_LOOKUPS = api.getLookups;
const REAL_UI_LIST_RESOURCE = api.ui_list_resource_v1;
const ORG = 'org_values_catalog';

const identity = {
  user: { id: 'usr_values_catalog', organization_id: ORG, access_scope_type: 'tenant' as const, access_scope_id: null },
  scope: { tenant: { id: ORG, label: 'Values Catalog Tenant', rank: 2 as const } },
  capabilities: ['labels.read', 'labels.reprint'],
};

function mockLabelsBackend(rows: { labelJobs?: unknown[]; transfers?: unknown[] }) {
  vi.spyOn(api, 'getLookups').mockImplementation((category) => (
    category === 'label_render_job_status'
      ? [
        { value: 'queued', label: 'Queued', is_default: true, rank: 10, metadata: { backend_values: ['pending'] } },
        { value: 'failed', label: 'Failed', is_default: false, rank: 30, metadata: { backend_values: ['failed'] } },
      ]
      : REAL_GET_LOOKUPS(category)
  ));
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) => {
    if (resource === 'label_jobs') return Promise.resolve({ rows: rows.labelJobs ?? [], total: rows.labelJobs?.length ?? 0 });
    if (resource === 'warehouse_transfer_summary') return Promise.resolve({ rows: rows.transfers ?? [], total: rows.transfers?.length ?? 0 });
    if (resource === 'route_run_directory' || resource === 'handling_units' || resource === 'labels' || resource === 'label_template_directory') {
      return Promise.resolve({ rows: [], total: 0 });
    }
    return REAL_UI_LIST_RESOURCE(resource, opts);
  });
}

function transfer(code: string, status: string, itemCount: number) {
  return { id: `wtr_${code}`, organization_id: ORG, transfer_code: code, status, item_count: itemCount, updated_at: '2026-05-23T03:10:00Z' };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Labels statuses and counts from the catalog', () => {
  it.each([
    ['en', 'Status in progress', 'in progress'],
    ['ar', 'الحالة قيد التنفيذ', 'قيد التنفيذ'],
  ] as const)('names a print request status on the failure card and its job row in %s', async (locale, cardStatus, rowStatus) => {
    mockLabelsBackend({
      labelJobs: [{
        id: 'lj_values_failed',
        target_type: 'shipment',
        target_id: 'shp_values_failed',
        status: 'in_progress',
        error_reason: 'render_failure',
        attempts: 1,
        max_attempts: 5,
        updated_at: '2026-05-24T09:25:00Z',
      }],
    });
    renderWithProviders(<LabelsModule />, { locale, identity });

    const failureCard = await screen.findByTestId('label-print-failure-readback');
    expect(failureCard).toHaveAttribute('data-label-job-status', 'in_progress');
    await waitFor(() => expect(failureCard).toHaveTextContent(cardStatus));
    expect(failureCard).not.toHaveTextContent('in_progress');

    const jobRow = screen.getByText('lj_values_failed').closest('tr') as HTMLElement;
    expect(within(jobRow).getByText(rowStatus)).toBeInTheDocument();
    expect(jobRow).not.toHaveTextContent('in_progress');
  });

  it('names the print queue status filters in Arabic', async () => {
    mockLabelsBackend({});
    renderWithProviders(<LabelsModule />, { locale: 'ar', identity });

    expect(await screen.findByTestId('labels-status-all')).toHaveTextContent(/^الكل$/);
    expect(screen.getByTestId('labels-status-queued')).toHaveTextContent(/^في الطابور$/);
    expect(screen.getByTestId('labels-status-failed')).toHaveTextContent(/^فشل$/);
  });

  it.each([
    ['en', ['WTR-1 - in transit - 1 item', 'WTR-2 - received - 2 items']],
    ['ar', ['WTR-1 - قيد النقل - عنصر واحد', 'WTR-2 - مستلم - عنصران', /^WTR-3 - مسودة - [3٣] عناصر$/, /^WTR-11 - ملغى - (11|١١) عنصرًا$/]],
  ] as const)('names transfer picker statuses and item counts in %s', async (locale, options) => {
    mockLabelsBackend({
      transfers: [
        transfer('WTR-1', 'in_transit', 1),
        transfer('WTR-2', 'received', 2),
        transfer('WTR-3', 'draft', 3),
        transfer('WTR-11', 'canceled', 11),
      ],
    });
    const user = userEvent.setup();
    renderWithProviders(<LabelsModule />, { locale, identity });
    await userEvent.setup().click(await screen.findByTestId('labels-tab-targets'));

    const workbench = await screen.findByTestId('route-run-label-workbench');
    const catalog = locale === 'ar' ? ar : en;
    await user.selectOptions(within(workbench).getByLabelText(catalog.platformLabels.labelsModule.labelTargetType), 'warehouse_transfer');
    const picker = within(workbench).getByLabelText(catalog.platformLabels.labelsModule.labelTarget);
    for (const option of options) {
      expect(await within(picker).findByRole('option', { name: option })).toBeInTheDocument();
    }
    expect(picker).not.toHaveTextContent('in_transit');
  });
});
