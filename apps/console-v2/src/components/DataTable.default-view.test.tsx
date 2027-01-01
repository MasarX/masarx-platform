// The view a list opens with: the caller's `defaultView` until this browser stores one, then the stored view.
import { beforeEach, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { DataTable } from './DataTable';
import { ownViewKey } from '@/test/helpers/saved-view';

const KEY = ownViewKey('default_view_test');
const COLUMNS = [
  { key: 'name', label: 'Rule' },
  { key: 'area', label: 'Area' },
];
const ROWS = [
  { id: 'r1', name: 'Alpha', area: 'Finance' },
  { id: 'r2', name: 'Bravo', area: 'Delivery' },
  { id: 'r3', name: 'Charlie', area: 'Finance' },
];

function table(
  defaultView?: Parameters<typeof DataTable>[0]['defaultView'],
  viewKey: string | undefined = 'default_view_test',
) {
  return <DataTable columns={COLUMNS} rows={ROWS} viewKey={viewKey} defaultView={defaultView} />;
}
const groups = (root: HTMLElement) =>
  [...root.querySelectorAll('.dt-group-row')].map((row) => row.getAttribute('data-group-key'));
const names = (root: HTMLElement) =>
  [...root.querySelectorAll('tbody tr:not(.dt-group-row)')].map(
    (row) => row.querySelectorAll('td')[1]?.textContent,
  );

describe('DataTable defaultView', () => {
  beforeEach(() => {
    localStorage.removeItem(KEY);
    localStorage.setItem('console-v2.locale', 'en');
  });

  it.each(['en', 'ar'] as const)('opens grouped and sorted when no view is stored in %s', (locale) => {
    const { container } = renderWithProviders(table({ groupBy: 'area', sort: 'name', sortDir: 'desc' }), {
      locale,
    });
    expect(groups(container)).toEqual(['Finance', 'Delivery']);
    expect(names(container)).toEqual(['Charlie', 'Alpha', 'Bravo']);
  });

  it('keeps server pages in order even with a saved filter and sort', async () => {
    const view = { sort: 'name', sortDir: 'desc', filters: { area: { op: 'eq', value: 'Finance' } } };
    localStorage.setItem(KEY, JSON.stringify({ activeViewId: 'default', views: { default: view } }));
    const { container } = renderWithProviders(
      <DataTable
        columns={COLUMNS}
        rows={ROWS}
        viewKey="default_view_test"
        serverSearch={{ value: '', onChange: () => {} }}
      />,
    );
    expect(names(container)).toEqual(['Alpha', 'Bravo', 'Charlie']);
    await userEvent.click(screen.getByText('Rule'));
    expect(names(container)).toEqual(['Alpha', 'Bravo', 'Charlie']);
  });

  it('applies without a viewKey', () => {
    const { container } = renderWithProviders(
      <DataTable columns={COLUMNS} rows={ROWS} defaultView={{ groupBy: 'area' }} />,
    );
    expect(groups(container)).toEqual(['Finance', 'Delivery']);
  });

  it('lets a stored view win, even one with no grouping', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        activeViewId: 'default',
        views: { default: { name: 'Default', sort: 'name', sortDir: 'desc', groupBy: null } },
      }),
    );
    const { container } = renderWithProviders(table({ groupBy: 'area', sort: 'name', sortDir: 'asc' }));
    expect(groups(container)).toEqual([]);
    expect(names(container)).toEqual(['Charlie', 'Bravo', 'Alpha']);
  });

  it('keeps a grouping the user cleared cleared on the next open', async () => {
    const first = renderWithProviders(table({ groupBy: 'area' }));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Clear group' }));
    first.unmount();
    const { container } = renderWithProviders(table({ groupBy: 'area' }));
    expect(groups(container)).toEqual([]);
  });

  it('matches a first view that a page wrote to storage itself', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ activeViewId: 'default', views: { default: { name: 'Default', groupBy: 'area' } } }),
    );
    const { container } = renderWithProviders(table({ groupBy: 'area' }));
    expect(groups(container)).toEqual(['Finance', 'Delivery']);
  });
});
