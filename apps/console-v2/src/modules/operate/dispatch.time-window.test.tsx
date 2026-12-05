import { waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import * as dataSource from '@/lib/data-source';
import { DISPLAY_TIME_ZONE, HOUR_MINUTE, resolveIntlLocale } from '@/lib/i18n';
import { DispatchModule } from '@/modules/operate/dispatch';
import { renderWithProviders } from '@/test/render';

const start = '2026-12-01T14:00:00Z';
const end = '2026-12-01T15:30:00Z';

it.each(['en', 'ar'] as const)('formats complete and incomplete stop windows in %s', async (locale) => {
  window.history.replaceState(null, '', '/operate/dispatch?route_stop=rs_44000');
  const list = dataSource.ui_list_resource_complete;
  const spy = vi.spyOn(dataSource, 'ui_list_resource_complete').mockImplementation(async (resource, options) => {
    const result = await list(resource, options);
    if (resource !== 'route_stops') return result;
    const rows = [[start, end], [null, end], [null, null]].map(([from, to], index) => ({
      id: 'rs_' + (44000 + index),
      organization_id: 'org_rashed',
      route_run_id: 'run_2841',
      shipment_id: 'shp_' + (9381201 + index),
      stop_kind: 'delivery',
      sequence_order: index + 1,
      planned_window_start_at: from,
      planned_window_end_at: to,
    }));
    return { ...result, rows, total: rows.length };
  });

  try {
    const { container } = renderWithProviders(<DispatchModule />, { locale, capabilities: ['all'] });
    const formatter = new Intl.DateTimeFormat(resolveIntlLocale(locale), {
      ...HOUR_MINUTE, calendar: 'gregory', hour12: true, timeZone: DISPLAY_TIME_ZONE,
    });
    await waitFor(() => {
      const labels = Array.from(container.querySelectorAll<HTMLTableRowElement>('.dnd-stop'), (row) => row.cells[4].textContent);
      expect(labels).toEqual([
        formatter.formatRange(new Date(start), new Date(end)),
        formatter.format(new Date(end)),
        '—',
      ]);
    });
    expect(container.querySelectorAll('.dnd-stop td.mono > bdi')).toHaveLength(3);
  } finally {
    spy.mockRestore();
    window.history.replaceState(null, '', '/operate/dispatch');
  }
});
