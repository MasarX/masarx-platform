import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { KvGrid } from './KvGrid';

// Live lookup rows carry an English label and, when a tenant sets one, metadata.label_ar.
const LOOKUPS: Record<
  string,
  Array<{ value: string; label: string; tone?: string; metadata?: Record<string, unknown> }>
> = {
  shipment_status: [{ value: 'in_transit', label: 'In transit', tone: 'info' }],
  kv_test_kind: [
    { value: 'fragile', label: 'Fragile', metadata: { label_ar: 'قابل للكسر' } },
    { value: 'bulky', label: 'Bulky' },
  ],
};

function grid(locale: 'en' | 'ar') {
  vi.spyOn(api, 'getLookups').mockImplementation(
    (category) => (LOOKUPS[category] ?? []) as ReturnType<typeof api.getLookups>,
  );
  return renderWithProviders(
    <KvGrid
      rows={[
        { key: 'status', label: 'S', value: 'in_transit', lookup: 'shipment_status' },
        { key: 'kind', label: 'K', value: 'fragile', lookup: 'kv_test_kind' },
        { key: 'other', label: 'O', value: 'bulky', lookup: 'kv_test_kind' },
        { key: 'note', label: 'N', value: 'Leave at desk' },
      ]}
    />,
    { locale },
  );
}

describe('KvGrid lookup labels', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the row labels in English', () => {
    grid('en');
    for (const label of ['In transit', 'Fragile', 'Bulky', 'Leave at desk'])
      expect(screen.getByText(label)).toBeInTheDocument();
  });

  it('shows Arabic labels from the row, then from the shared catalog, and keeps the tone', () => {
    grid('ar');
    expect(screen.getByText('قابل للكسر')).toBeInTheDocument();
    expect(screen.queryByText('In transit')).not.toBeInTheDocument();
    const status = document.querySelector('.kvgrid__row .chip')!;
    expect(status.textContent).toMatch(/^[\u0600-\u06FF ]+$/);
    expect(status).toHaveClass('chip--info');
    // No Arabic name anywhere: the stored name still reads better than the key.
    expect(screen.getByText('Bulky')).toBeInTheDocument();
  });
});
