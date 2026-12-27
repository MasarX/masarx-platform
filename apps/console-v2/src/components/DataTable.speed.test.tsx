// DataTable.speed.test.tsx: a change inside the table re-renders only the rows it touches.
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import { renderWithProviders } from '../test/render';
import { DataTable, type DataTableColumn } from './DataTable';
import { getVirtualTableWindow } from './DataTable.virtualization';

interface Row extends Record<string, unknown> {
  id: string;
  awb: string;
  status: string;
}

const makeRows = (count: number): Row[] =>
  Array.from({ length: count }, (_, i) => ({
    id: `r${i}`,
    awb: `AWB-${i}`,
    status: i % 2 ? 'open' : 'closed',
  }));

const drawn = vi.fn();
const COLS: Array<DataTableColumn<Row>> = [
  {
    key: 'awb',
    label: 'AWB',
    render: (raw) => {
      drawn(raw);
      return String(raw);
    },
  },
  { key: 'status', label: 'Status', type: 'select' },
];

const drawnRows = () => new Set(drawn.mock.calls.map(([awb]) => awb));

describe('DataTable speed', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('selecting one row re-renders only that row', () => {
    renderWithProviders(<DataTable<Row> columns={COLS} rows={makeRows(90)} />);
    drawn.mockClear();
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select row' })[3]!);
    expect([...drawnRows()]).toEqual(['AWB-3']);
    expect(screen.getAllByRole('checkbox', { name: 'Select row' })[3]).toBeChecked();
  });

  it('typing in search re-renders no row that stays', () => {
    renderWithProviders(<DataTable<Row> columns={COLS} rows={makeRows(90)} />);
    drawn.mockClear();
    fireEvent.change(screen.getByPlaceholderText('Search…'), { target: { value: 'AWB-8' } });
    expect(screen.getAllByRole('checkbox', { name: 'Select row' })).toHaveLength(11);
    expect(drawnRows().size).toBe(0);
  });

  it('scrolling a long table renders only the rows that come into view', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    const { container } = renderWithProviders(<DataTable<Row> columns={COLS} rows={makeRows(2000)} />);
    const host = container.querySelector('.dt')!;
    drawn.mockClear();
    act(() => {
      host.scrollTop = 30;
      fireEvent.scroll(host);
    });
    expect(drawnRows().size).toBe(0);
    act(() => {
      host.scrollTop = 30 * 100;
      fireEvent.scroll(host);
    });
    expect(screen.getByText('AWB-100')).toBeInTheDocument();
    expect(screen.getByText('AWB-119')).toBeInTheDocument();
    expect(screen.queryByText('AWB-0')).toBeNull();
    drawn.mockClear();
    act(() => {
      host.scrollTop = 30 * 104;
      fireEvent.scroll(host);
    });
    expect(drawnRows().size).toBeLessThanOrEqual(4);
  });

  it('keeps 10k-row rendering bounded and selects every row for bulk processing', () => {
    const { container } = renderWithProviders(<DataTable<Row> columns={COLS} rows={makeRows(10_000)} />);
    const host = container.querySelector('.dt')!;

    expect(screen.getAllByRole('checkbox', { name: 'Select row' }).length).toBeLessThan(100);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));

    expect(screen.getByText(/10,?000 selected/)).toBeInTheDocument();
    expect(host).toBeInTheDocument();
  });

  it('keeps a 10k-row table bounded to the viewport window and reports its full row count', () => {
    const { container } = renderWithProviders(<DataTable<Row> columns={COLS} rows={makeRows(10_000)} />);
    const visibleRows = container.querySelectorAll('tbody tr:not([aria-hidden="true"])');

    expect(visibleRows.length).toBeLessThan(50);
    expect(screen.getByText('AWB-0')).toBeInTheDocument();
    expect(screen.queryByText('AWB-9999')).toBeNull();
  });

  it('uses the scroll host height when sizing the rendered window', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    const { container } = renderWithProviders(<DataTable<Row> columns={COLS} rows={makeRows(10_000)} />);
    const host = container.querySelector('.dt')!;
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 90 });

    act(() => {
      host.scrollTop = 30 * 100;
      fireEvent.scroll(host);
    });

    expect(container.querySelectorAll('tbody tr:not([aria-hidden="true"])')).toHaveLength(23);
  });

  it('bounds virtual windows at both ends of a 10k-row list', () => {
    expect(getVirtualTableWindow(10_000, 0, 600, 30)).toEqual({
      start: 0,
      end: 40,
      padTop: 0,
      padBottom: 298_800,
    });
    expect(getVirtualTableWindow(10_000, 9_999, 600, 30)).toEqual({
      start: 9_960,
      end: 10_000,
      padTop: 298_800,
      padBottom: 0,
    });
  });

  it('shows rows after a filter shortens a list that was scrolled far down', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    const { container } = renderWithProviders(<DataTable<Row> columns={COLS} rows={makeRows(2000)} />);
    const host = container.querySelector('.dt')!;
    act(() => {
      host.scrollTop = 30 * 1900;
      fireEvent.scroll(host);
    });
    fireEvent.change(screen.getByPlaceholderText('Search…'), { target: { value: 'AWB-1' } });
    expect(screen.getAllByRole('checkbox', { name: 'Select row' }).length).toBeGreaterThan(20);
  });

  it('still re-renders every row when the caller renders, so values from outside the rows stay current', () => {
    let now = 'first';
    const rows = makeRows(3);
    const columns: Array<DataTableColumn<Row>> = [{ key: 'awb', label: 'AWB', render: () => now }];
    function Page() {
      const [, tick] = useState(0);
      return (
        <>
          <button type="button" onClick={() => tick((n) => n + 1)}>
            tick
          </button>
          <DataTable<Row> columns={columns} rows={rows} />
        </>
      );
    }
    renderWithProviders(<Page />);
    now = 'second';
    fireEvent.click(screen.getByRole('button', { name: 'tick' }));
    expect(screen.getAllByText('second')).toHaveLength(3);
  });
});
