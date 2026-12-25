// The shipment panel's section line, its More list, and the next-step row.
import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { Drawer } from '@/components/Drawer';
import * as api from '@/lib/api';
import { ServiceTypeText, ShipmentOverview, ShipmentSections, type ShipmentSection } from '../shipment-panel';

const sections: ShipmentSection[] = [
  { id: 'timeline', label: 'Timeline', render: () => <p>timeline body</p> },
  { id: 'tasks', label: 'Tasks', count: 2, render: () => <p>tasks body</p> },
  { id: 'labels', label: 'Labels', more: true, render: () => <p>labels body</p> },
  { id: 'audit', label: 'Audit', more: true, render: () => <p>audit body</p> },
];

const onClose = vi.fn();
const renderSections = (initialSection = 'timeline') =>
  renderWithProviders(
    <Drawer open title="Shipment" onClose={onClose}>
      <ShipmentSections sections={sections} initialSection={initialSection} overview={() => null} />
    </Drawer>,
  );

describe('ShipmentSections', () => {
  it('opens a section from More with the keyboard and keeps focus on it', async () => {
    const user = userEvent.setup();
    renderSections();
    expect(screen.getByText('timeline body')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Audit' })).toBeNull();

    const more = screen.getByRole('button', { name: 'More' });
    more.focus();
    await user.keyboard('{Enter}');
    expect(more).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('tab', { name: 'Labels' })).toHaveFocus();
    await user.keyboard('{ArrowDown}{Enter}');

    expect(await screen.findByText('audit body')).toBeInTheDocument();
    expect(more).toHaveAttribute('aria-expanded', 'false');
    const audit = screen.getByRole('tab', { name: 'Audit' });
    expect(audit).toHaveAttribute('aria-selected', 'true');
    expect(audit).toHaveFocus();
  });

  it('closes More on Escape without closing the drawer', async () => {
    const user = userEvent.setup();
    onClose.mockClear();
    renderSections();
    const more = screen.getByRole('button', { name: 'More' });
    await user.click(more);
    await user.keyboard('{Escape}');
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(more).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('opens on a deep-linked section and falls back to the first for an unknown one', () => {
    const { unmount } = renderSections('labels');
    expect(screen.getByRole('tab', { name: 'Labels' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('labels body')).toBeInTheDocument();
    unmount();
    renderSections('missing');
    expect(screen.getByText('timeline body')).toBeInTheDocument();
  });
});

describe('ShipmentOverview', () => {
  const overview = (openTaskCount: number, onOpenTasks = vi.fn()) => (
    <ShipmentOverview
      shipmentId="shp_panel"
      facts={[]}
      details={[]}
      atRisk={false}
      openTaskCount={openTaskCount}
      onOpenTasks={onOpenTasks}
    />
  );

  it('names the first open task as the next step and opens the tasks', async () => {
    const user = userEvent.setup();
    const list = vi.spyOn(api, 'ui_list_resource_v1').mockResolvedValue({
      rows: [
        { id: 't1', status: 'completed', task_type: 'address_review' },
        { id: 't2', status: 'open', task_type: 'unlisted_type', sla_due_at: '2026-05-08T10:00:00Z' },
      ],
      total: 2,
      page: 0,
      page_size: 100,
    } as never);
    const onOpenTasks = vi.fn();
    renderWithProviders(overview(1, onOpenTasks), { capabilities: ['all'] });
    const next = await screen.findByRole('button', { name: /Next step/ });
    expect(next).toHaveTextContent('May 8, 2026');
    await user.click(next);
    expect(onOpenTasks).toHaveBeenCalledTimes(1);
    list.mockRestore();
  });

  it('reads no tasks when the shipment has none open', async () => {
    const list = vi.spyOn(api, 'ui_list_resource_v1');
    renderWithProviders(overview(0), { capabilities: ['all'] });
    await waitFor(() => expect(screen.getByText('References and sender')).toBeInTheDocument());
    expect(list.mock.calls.filter(([resource]) => resource === 'tasks')).toEqual([]);
    expect(screen.queryByRole('button', { name: /Next step/ })).toBeNull();
    list.mockRestore();
  });
});

describe('ServiceTypeText', () => {
  it('shows the service as plain text, not a chip', () => {
    renderWithProviders(<ServiceTypeText value="same_day" />);
    expect(screen.getByText('Same day')).not.toHaveClass('chip');
  });
});
