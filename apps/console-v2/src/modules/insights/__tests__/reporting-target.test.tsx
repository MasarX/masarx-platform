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

  it('shows a KPI once when both reads return it', async () => {
    vi.spyOn(api, 'dashboardKpis').mockResolvedValue([
      { key: 'exception_rate', label: 'Exception rate', value: 2.1 },
    ]);
    renderWithProviders(<ReportingModule />, { capabilities: ['all'] });
    await screen.findByTestId('kpi-card-exception_rate');
    await waitFor(() => expect(screen.getAllByText('Exception rate')).toHaveLength(1));
    expect(screen.queryByTestId('kpi-strip-canonical')).toBeNull();
  });
});
