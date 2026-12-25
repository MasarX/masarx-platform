// Reporting: target, trend and the area filter.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { renderWithProviders } from '@/test/render';
import { ReportingModule } from '../reporting';

describe('ReportingModule targets and area filter', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('shows the target and the status next to the value', async () => {
    renderWithProviders(<ReportingModule />, { capabilities: ['all'] });
    const onTime = await screen.findByTestId('kpi-card-on_time_delivery_rate');
    await waitFor(() => expect(onTime).toHaveTextContent('Target: 92% or more'));
    expect(onTime).toHaveTextContent('On target');
    const exceptions = screen.getByTestId('kpi-card-exception_rate');
    await waitFor(() => expect(exceptions).toHaveTextContent('Target: 1.5% or less'));
    expect(exceptions).toHaveTextContent('Watch');
  });

  it('shows no target for a figure that has none', async () => {
    renderWithProviders(<ReportingModule />, { capabilities: ['all'] });
    const partners = await screen.findByTestId('kpi-card-active_partners');
    await waitFor(() => expect(partners).toHaveTextContent('Active partners'));
    expect(partners).not.toHaveTextContent(/target/i);
  });

  it('filters the whole page to one area, in Arabic too', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ReportingModule />, { locale: 'ar', capabilities: ['all'] });
    await screen.findByTestId('kpi-card-active_partners');
    await user.click(screen.getByRole('tab', { name: /^العمليات/ }));
    expect(screen.getByTestId('kpi-card-exception_rate')).toBeInTheDocument();
    expect(screen.queryByTestId('kpi-card-active_partners')).toBeNull();
    expect(screen.queryByTestId('kpi-strip-canonical')).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId('kpi-card-exception_rate')).toHaveTextContent('الهدف: 1.5٪ أو أقل'),
    );
  });

  it('moves between areas with the arrow keys', async () => {
    renderWithProviders(<ReportingModule />, { capabilities: ['all'] });
    const all = await screen.findByRole('tab', { name: /^All/ });
    all.focus();
    fireEvent.keyDown(all, { key: 'ArrowRight' });
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /^Operations/ })).toHaveAttribute('aria-selected', 'true'),
    );
  });

  it('counts operations over the picked period', async () => {
    const user = userEvent.setup();
    const read = vi.spyOn(api, 'dashboardPeriodFigures');
    renderWithProviders(<ReportingModule />, { capabilities: ['all'] });
    expect(await screen.findByTestId('kpi-strip-canonical')).toHaveTextContent('New shipments');
    expect(read).toHaveBeenLastCalledWith(10_080, expect.any(String));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Time range' }), 'Last 30d');
    await waitFor(() => expect(read).toHaveBeenLastCalledWith(43_200, expect.any(String)));
  });

  it('keeps the areas when the period figures cannot load', async () => {
    vi.spyOn(api, 'dashboardPeriodFigures').mockRejectedValue(new Error('down'));
    renderWithProviders(<ReportingModule />, { capabilities: ['all'] });
    expect(await screen.findByText('Could not load dashboard projections.')).toBeInTheDocument();
    expect(screen.getByTestId('kpi-card-exception_rate')).toBeInTheDocument();
  });

  it('dates a figure that is more than a day old', async () => {
    renderWithProviders(<ReportingModule />, { capabilities: ['all'] });
    const card = await screen.findByTestId('kpi-card-exception_rate');
    await waitFor(() => expect(card).toHaveTextContent(/As of .*20\d\d/));
  });
});
