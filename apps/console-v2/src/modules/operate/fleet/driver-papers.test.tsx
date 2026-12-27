import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as source from '@/lib/data-source/driver-requests';
import type { DriverPaper } from '@/lib/data-source/driver-requests';
import ar from '@/lib/seed-raw/i18n/areas/ar/driver-requests';
import en from '@/lib/seed-raw/i18n/areas/en/driver-requests';
import { DriverPapers } from './driver-papers';

const words = en.driverRequests.papers;
const paper = (patch: Partial<DriverPaper>): DriverPaper => ({
  id: 'kyc_1',
  kind: 'document',
  doc_key: 'licenseDoc',
  state: 'pending',
  driver_user_id: 'usr_1',
  driver_name: 'Sample Driver',
  driver_code: null,
  vehicle: null,
  submitted_at: '2026-12-01T09:00:00Z',
  reviewed_at: null,
  reviewed_by_name: null,
  reason: null,
  expires_on: null,
  is_own: false,
  ...patch,
});
const list = (...items: DriverPaper[]) =>
  vi.spyOn(source, 'listDriverPapers').mockResolvedValue({ total: items.length, items });
const both = { capabilities: ['fleet.read', 'fleet.write'] };

async function openRow() {
  await userEvent.click(await screen.findByText('Sample Driver'));
  return screen.findByRole('dialog');
}

describe('DriverPapers', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:paper', revokeObjectURL: () => {} }),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows the paper and approves it with an expiry date', async () => {
    list(paper({}));
    const review = vi.spyOn(source, 'reviewDriverPaper').mockResolvedValue();
    renderWithProviders(<DriverPapers />, both);
    const drawer = await openRow();
    expect(await within(drawer).findByRole('img')).toHaveAttribute('src', 'blob:paper');
    await userEvent.type(within(drawer).getByLabelText(words.expiryLabel), '2030-01-31');
    await userEvent.click(within(drawer).getByRole('button', { name: words.approve }));
    await waitFor(() => expect(review).toHaveBeenCalled());
    expect(review.mock.calls[0]![0]).toEqual({
      id: 'kyc_1',
      decision: 'approve',
      reason: undefined,
      expiresOn: '2030-01-31',
    });
  });

  it('needs a reason to refuse and explains a server refusal', async () => {
    list(paper({}));
    const review = vi.spyOn(source, 'reviewDriverPaper').mockRejectedValue(new Error('driver_kyc_replaced'));
    renderWithProviders(<DriverPapers />, both);
    const drawer = await openRow();
    await userEvent.click(within(drawer).getByRole('button', { name: words.refuse }));
    expect(within(drawer).getByRole('button', { name: words.refuseAction })).toBeDisabled();
    await userEvent.type(within(drawer).getByLabelText(en.driverRequests.reasonForDriver), 'Blurred');
    await userEvent.click(within(drawer).getByRole('button', { name: words.refuseAction }));
    expect(await within(drawer).findByRole('alert')).toHaveTextContent(words.errors.driver_kyc_replaced);
    expect(review.mock.calls[0]![0]).toMatchObject({ decision: 'refuse', reason: 'Blurred' });
  });

  it('gives a reader neither the photo nor the answer buttons', async () => {
    list(paper({}));
    const file = vi.spyOn(source, 'fetchDriverPaperFile');
    renderWithProviders(<DriverPapers />, { capabilities: ['fleet.read'] });
    const drawer = await openRow();
    expect(within(drawer).queryByRole('button', { name: words.approve })).toBeNull();
    expect(file).not.toHaveBeenCalled();
  });

  it('does not let a person review their own papers', async () => {
    list(paper({ is_own: true }));
    renderWithProviders(<DriverPapers />, both);
    const drawer = await openRow();
    expect(within(drawer).getByText(words.own)).toBeInTheDocument();
    expect(within(drawer).queryByRole('button', { name: words.approve })).toBeNull();
  });

  it('stays closed without fleet.read', () => {
    const read = list(paper({}));
    renderWithProviders(<DriverPapers />, { capabilities: [] });
    expect(screen.getByText(words.denied)).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });

  it('reads in Arabic, with an unknown paper kind in words', async () => {
    list(paper({ doc_key: 'new_kind' }));
    renderWithProviders(<DriverPapers />, { ...both, locale: 'ar' });
    expect(await screen.findByText(ar.driverRequests.papers.kind.other)).toBeInTheDocument();
    expect(screen.getByText(ar.driverRequests.papers.state.pending)).toBeInTheDocument();
    expect(screen.queryByText('new_kind')).toBeNull();
  });
});
