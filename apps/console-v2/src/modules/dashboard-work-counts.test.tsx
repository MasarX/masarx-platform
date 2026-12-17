// The Console V2 first screen leads with the role's work counts (#2322): the readable navigation lists,
// with the counts ui_dashboard_metrics_v1 returns, picked by the shared rule the Console and Portal home use.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { WorkCountsStrip } from '@/modules/dashboard';
import * as api from '@/lib/api';
import enDashboard from '@/lib/seed-raw/i18n/areas/en/dashboard';
import arDashboard from '@/lib/seed-raw/i18n/areas/ar/dashboard';

const COPY = { en: enDashboard.dashboard.work, ar: arDashboard.dashboard.work } as const;

// ui_navigation_v1 rows as the live loader keeps them: `route` plus the row's own `resource`.
function navigation(items: Array<{ key: string; route: string; resource?: string }>) {
  return {
    app: 'console',
    groups: [
      {
        id: 'operate',
        label: 'Operate',
        items: items.map((item) => ({ ...item, label: item.key, icon: 'box', capability: null })),
      },
    ],
  };
}

describe('Console V2 home work counts (#2322)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('shows the counts for the lists the role can open, each linking to its page', async () => {
    vi.spyOn(api, 'getNavigation').mockReturnValue(
      navigation([
        { key: 'shipments', route: '/operate/shipments', resource: 'shipments' },
        { key: 'review', route: '/workflows/review-queue', resource: 'tasks' },
        { key: 'dispatch', route: '/operate/dispatch' },
      ]),
    );
    const counts = vi.spyOn(api, 'dashboardWorkCounts').mockResolvedValue([
      { resource: 'shipments', total: 12 },
      { resource: 'tasks', total: 3 },
    ]);

    renderWithProviders(<WorkCountsStrip />, { capabilities: ['all'] });

    const strip = await screen.findByTestId('dashboard-work-counts');
    expect(counts).toHaveBeenCalledWith(['shipments', 'tasks']);
    const links = within(strip).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/operate/shipments',
      '/workflows/review-queue',
    ]);
    expect(links[0]).toHaveTextContent('12');
    expect(links[1]).toHaveTextContent('3');
    expect(screen.queryByTestId('dashboard-work-view-only')).not.toBeInTheDocument();
  });

  it('requests only registered lists readable in the current scope, even when the pages are visible', async () => {
    vi.spyOn(api, 'getNavigation').mockReturnValue(
      navigation([
        { key: 'dashboard', route: '/', resource: 'dashboard' },
        { key: 'review', route: '/workflows/review-queue', resource: 'tasks' },
        { key: 'drivers', route: '/operate/fleet/drivers', resource: 'drivers' },
        { key: 'shipments', route: '/operate/shipments', resource: 'shipments' },
      ]),
    );
    vi.spyOn(api, 'getReadRegistry').mockReturnValue({
      tasks: { capability_read: 'tasks.read' },
      drivers: { capability_read: 'fleet.read', read_scope_types: ['tenant'] },
      shipments: { capability_read: 'shipments.read' },
    });
    const counts = vi
      .spyOn(api, 'dashboardWorkCounts')
      .mockResolvedValue([{ resource: 'shipments', total: 0 }]);

    renderWithProviders(<WorkCountsStrip />, {
      identity: { user: { access_scope_type: 'platform' }, capabilities: ['shipments.read', 'fleet.read'] },
    });

    const strip = await screen.findByTestId('dashboard-work-counts');
    expect(counts).toHaveBeenCalledTimes(1);
    expect(counts).toHaveBeenCalledWith(['shipments']);
    expect(within(strip).getByRole('link')).toHaveAttribute('href', '/operate/shipments');
  });

  it.each(['en', 'ar'] as const)(
    'shows the single view line when no count can be read (%s)',
    async (locale) => {
      vi.spyOn(api, 'getNavigation').mockReturnValue(
        navigation([{ key: 'shipments', route: '/operate/shipments', resource: 'shipments' }]),
      );
      vi.spyOn(api, 'dashboardWorkCounts').mockResolvedValue([{ resource: 'shipments', total: null }]);

      renderWithProviders(<WorkCountsStrip />, { capabilities: ['all'], locale });

      await waitFor(() =>
        expect(screen.getByTestId('dashboard-work-view-only')).toHaveTextContent(COPY[locale].noCounts),
      );
      const line = screen.getByTestId('dashboard-work-view-only');
      expect(within(line).getByRole('link')).toHaveAttribute('href', '/operate/shipments');
      expect(screen.queryByTestId('dashboard-work-counts')).not.toBeInTheDocument();
    },
  );

  it('does not read counts when no page the role can open lists a resource', async () => {
    vi.spyOn(api, 'getNavigation').mockReturnValue(
      navigation([{ key: 'dispatch', route: '/operate/dispatch' }]),
    );
    const counts = vi.spyOn(api, 'dashboardWorkCounts');

    renderWithProviders(<WorkCountsStrip />, { capabilities: ['all'] });

    await waitFor(() => expect(screen.getByTestId('dashboard-work-view-only')).toBeInTheDocument());
    expect(counts).not.toHaveBeenCalled();
  });
});
