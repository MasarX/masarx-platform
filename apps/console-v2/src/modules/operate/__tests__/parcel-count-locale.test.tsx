import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ds from '@/lib/data-source';
import { DispatchModule } from '@/modules/operate/dispatch';
import { ExceptionsModule } from '@/modules/operate/exceptions';
import { renderWithProviders } from '@/test/render';
import { exceptionReturnOperatorIdentity, exceptionTaskRows } from './exceptions-return.fixtures';

const count = 1234;

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe.each([
  {
    locale: 'en',
    region: 'en-US',
    duplicate: 'Scanned 1,234 times',
    scanned: 'Loaded ×1,234',
    attemptLabel: 'Tries',
    attempts: '1,234',
  },
  {
    locale: 'ar',
    region: 'ar-EG',
    duplicate: 'مُسحت ١٬٢٣٤ مرات',
    scanned: 'محمّلة ×١٬٢٣٤',
    attemptLabel: 'المحاولات',
    attempts: '١٬٢٣٤',
  },
] as const)('parcel counts in $region', ({ locale, region, duplicate, scanned, attemptLabel, attempts }) => {
  it('formats duplicate and scanned counts on the Dispatch stop list', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([region]);
    window.history.replaceState(null, '', '/operate/dispatch?route_stop=rs_44000');
    const list = ds.ui_list_resource_complete;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, options) => {
      if (resource !== 'route_stops') return list(resource, options);

      const rows = ['duplicate', 'scanned'].map((status, index) => ({
        id: 'rs_' + (44000 + index),
        organization_id: 'org_rashed',
        route_run_id: 'run_2841',
        shipment_id: 'shp_' + (9381201 + index),
        stop_kind: 'delivery',
        sequence_order: index + 1,
        load_scan_count: count,
        load_scan_status: status,
      }));
      return { rows, total: rows.length };
    });

    renderWithProviders(<DispatchModule />, { locale, capabilities: ['all'] });

    expect(await screen.findByText(duplicate)).toBeInTheDocument();
    expect(screen.getByText(scanned)).toBeInTheDocument();
  });

  it('formats the attempt count in the Exceptions task details', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([region]);
    vi.spyOn(ds, 'resolve_ndr_branch_next_action_v1').mockResolvedValue('reschedule');
    vi.spyOn(ds, 'listTasks').mockResolvedValue(exceptionTaskRows.map((task) => ({
      ...task,
      attempt_count: count,
      sla_due_at: '2026-05-07T10:00:00Z',
    })));

    renderWithProviders(<ExceptionsModule />, { locale, identity: exceptionReturnOperatorIdentity });

    const user = userEvent.setup();
    await user.click(await screen.findByText(exceptionTaskRows[0].task_id));
    const drawer = await screen.findByRole('dialog');
    const attemptRow = within(drawer).getByText(attemptLabel, { selector: '.kvgrid *' }).closest<HTMLElement>('.kvgrid__row')!;
    expect(within(attemptRow).getByText(attempts)).toBeInTheDocument();
  });
});
