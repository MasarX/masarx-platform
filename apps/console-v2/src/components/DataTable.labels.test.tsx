// Column, group and row names in the table: the words on screen, in the active language, never a raw key or id.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { DataTable } from './DataTable';

const LABELS = {
  en: { ref: 'Reference', status: 'Status', area: 'Area' },
  ar: { ref: 'المرجع', status: 'الحالة', area: 'المجال' },
};
const AREA = { en: 'Finance', ar: 'المالية' };

describe('DataTable group and sort names', () => {
  beforeEach(() => {
    vi.spyOn(api, 'getLookups').mockImplementation((category) =>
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
  const heads = (root: HTMLElement) => [...root.querySelectorAll('.dt-group-name')].map((node) => node.textContent);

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
