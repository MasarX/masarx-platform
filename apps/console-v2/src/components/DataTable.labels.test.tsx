// Column, group and row names in the table: the words on screen, in the active language, never a raw key or id.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { Chip } from './Chip';
import { DataTable } from './DataTable';

const LABELS = {
  en: { ref: 'Reference', status: 'Status', area: 'Area' },
  ar: { ref: 'المرجع', status: 'الحالة', area: 'المجال' },
};
const AREA = { en: 'Finance', ar: 'المالية' };

describe('DataTable group and sort names', () => {
  beforeEach(() => {
    vi.spyOn(api, 'getLookups').mockImplementation(
      (category) =>
        (category === 'shipment_status'
          ? [{ value: 'in_transit', label: 'In transit', tone: 'info' }]
          : []) as ReturnType<typeof api.getLookups>,
    );
  });
  afterEach(() => vi.restoreAllMocks());

  const table = (locale: 'en' | 'ar', groupBy: string) => (
    <DataTable
      columns={[
        { key: 'ref_code', label: LABELS[locale].ref },
        { key: 'status_key', label: LABELS[locale].status, lookup: 'shipment_status' },
        { key: 'area_key', label: LABELS[locale].area, searchText: () => AREA[locale] },
      ]}
      rows={[
        { id: 'r1', ref_code: 'A-1', status_key: 'in_transit', area_key: 'fin' },
        { id: 'r2', ref_code: 'A-2', status_key: 'awaiting_pickup', area_key: 'fin' },
      ]}
      defaultView={{ groupBy, sort: 'ref_code' }}
    />
  );
  const heads = (root: HTMLElement) =>
    [...root.querySelectorAll('.dt-group-name')].map((node) => node.textContent);

  it('uses the column label and lookup label in English', () => {
    const { container } = renderWithProviders(table('en', 'status_key'), { locale: 'en' });
    expect(heads(container)).toEqual(['StatusIn transit', 'StatusAwaiting Pickup']);
    expect(screen.getByText('Sort: Reference ↑')).toBeInTheDocument();
    expect(screen.getByText('Group: Status')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sort · Reference ↑' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Group by Status' })).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/status_key|ref_code|\(missing\)/);
  });

  it('uses the column label and lookup label in Arabic', () => {
    const { container } = renderWithProviders(table('ar', 'status_key'), { locale: 'ar' });
    expect(heads(container)[0]).toMatch(/^الحالة[\u0600-\u06FF ]+$/);
    expect(container.querySelector('td .chip--info')?.textContent).toMatch(/^[\u0600-\u06FF ]+$/);
    expect(screen.getByText('الفرز: المرجع ↑')).toBeInTheDocument();
    expect(screen.getByText('التجميع: الحالة')).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/status_key|ref_code|\(missing\)/);
  });

  it.each(['en', 'ar'] as const)('uses the text a rendered column shows in %s', (locale) => {
    const { container } = renderWithProviders(table(locale, 'area_key'), { locale });
    expect(heads(container)).toEqual([LABELS[locale].area + AREA[locale]]);
  });
});

describe('DataTable row names', () => {
  afterEach(() => vi.restoreAllMocks());

  const ID = '3f0c9a52-7d1e-4b86-9c55-0a1b2c3d4e5f';
  const rowLabel = (root: HTMLElement) => root.querySelector('tbody tr')?.getAttribute('aria-label');
  const open = (
    locale: 'en' | 'ar',
    row: Record<string, unknown>,
    entityKind: string,
    columns: Parameters<typeof DataTable>[0]['columns'],
  ) =>
    renderWithProviders(
      <DataTable columns={columns} rows={[row]} entityKind={entityKind} onRowClick={() => {}} />,
      {
        locale,
      },
    ).container;

  it.each([
    ['en', 'shipment', 'Open shipment AWB-1'],
    ['ar', 'shipment', 'فتح الشحنة AWB-1'],
    ['en', 'users', 'Open user AWB-1'],
    ['en', 'import_jobs', 'Open AWB-1'],
    ['ar', 'import_jobs', 'فتح AWB-1'],
  ] as const)('names a row in %s for %s', (locale, kind, label) => {
    expect(rowLabel(open(locale, { id: ID, awb: 'AWB-1' }, kind, [{ key: 'awb', label: 'AWB' }]))).toBe(
      label,
    );
  });

  it.each([
    ['en', 'Open Card payment'],
    ['ar', 'فتح دفع بالبطاقة'],
  ] as const)('falls back to the first text the row shows in %s', (locale, label) => {
    const shown = locale === 'ar' ? 'دفع بالبطاقة' : 'Card payment';
    const columns = [
      { key: 'id', label: 'ID' },
      { key: 'note', label: 'Note' },
      {
        key: 'kind',
        label: 'Kind',
        render: () => (
          <span>
            <Chip label={shown} />
          </span>
        ),
      },
      { key: 'status', label: 'Status' },
    ];
    expect(
      rowLabel(
        open(locale, { id: ID, note: null, kind: 'card_payment', status: 'x' }, 'finance_event', columns),
      ),
    ).toBe(label);
  });

  it.each([
    ['en', 'Open In transit'],
    ['ar', /^فتح [\u0600-\u06FF ]+$/],
  ] as const)('reads a lookup cell by its label in %s', (locale, label) => {
    vi.spyOn(api, 'getLookups').mockReturnValue([{ value: 'in_transit', label: 'In transit' }] as ReturnType<
      typeof api.getLookups
    >);
    const columns = [{ key: 'status', label: 'Status', lookup: 'shipment_status' }];
    expect(rowLabel(open(locale, { id: ID, status: 'in_transit' }, 'finance_event', columns))).toMatch(label);
  });

  it.each([
    ['en', 'Open record'],
    ['ar', 'فتح السجل'],
  ] as const)('never reads out an id when the row shows no words in %s', (locale, label) => {
    expect(rowLabel(open(locale, { id: ID }, 'finance_event', [{ key: 'id', label: 'ID' }]))).toBe(label);
  });
});
