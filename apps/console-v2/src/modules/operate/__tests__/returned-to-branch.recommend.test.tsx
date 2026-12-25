// returned-to-branch.recommend.test.tsx — covers CLAIM-OPERATIONS-WIRING
// (Phase C1) recommendation chip per row sourced from
// `resolve_ndr_branch_next_action_v1`.
//
// Asserted behavior:
//   1. Module mount fires `resolve_ndr_branch_next_action_v1` for visible
//      returned-to-branch rows (with organization_id forwarded from scope).
//   2. The chip text reflects one of the canonical action labels.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { ReturnedToBranchModule, daysAtBranch } from '@/modules/operate/returned-to-branch';
import * as ds from '@/lib/data-source';
import {
  exceptionReturnOperatorIdentity,
  returnedToBranchRows,
} from './exceptions-return.fixtures';

const NDR_SPY = vi.spyOn(ds, 'resolve_ndr_branch_next_action_v1');
const RETURN_LIST_SPY = vi.spyOn(ds.return_to_branch_shipments_v1, 'list');

beforeEach(() => {
  NDR_SPY.mockClear();
  NDR_SPY.mockResolvedValue('reschedule');
  RETURN_LIST_SPY.mockClear();
  RETURN_LIST_SPY.mockResolvedValue(returnedToBranchRows);
});

describe('ReturnedToBranchModule · canonical NDR recommendation (Phase C1)', () => {
  it('fires resolve_ndr_branch_next_action_v1 for visible rows', async () => {
    renderWithProviders(<ReturnedToBranchModule />, { identity: exceptionReturnOperatorIdentity });
    await waitFor(() => {
      expect(NDR_SPY).toHaveBeenCalled();
    });
    const args = NDR_SPY.mock.calls[0]?.[0] as
      | { organization_id?: string; shipment_action_type?: string; service_type?: string }
      | undefined;
    expect(args?.organization_id).toBeTruthy();
    // The shipment_action_type is the canonical seam used for return-to-branch.
    expect(args?.shipment_action_type).toBe('return_to_branch_intake');
  });

  it('renders a recommended chip with one of the canonical labels', async () => {
    renderWithProviders(<ReturnedToBranchModule />, { identity: exceptionReturnOperatorIdentity });
    await waitFor(() => {
      const chips = Array.from(document.querySelectorAll('.dt__table tbody .chip'))
        .map((c) => (c.textContent ?? '').trim());
      // Plain words, never the stored code.
      expect(chips).toContain('Reschedule');
      expect(chips).not.toContain('reschedule');
    });
  });

  it('uses the step the list already carries instead of asking again', async () => {
    RETURN_LIST_SPY.mockResolvedValue([{ ...returnedToBranchRows[0], next_action: 'customer_pickup' }]);
    renderWithProviders(<ReturnedToBranchModule />, { identity: exceptionReturnOperatorIdentity });
    expect(await screen.findByText('Customer pickup')).toBeInTheDocument();
    expect(NDR_SPY).not.toHaveBeenCalled();
  });
});

describe('ReturnedToBranchModule · reason and time at the branch', () => {
  const cells = async (row: Record<string, unknown>) => {
    RETURN_LIST_SPY.mockResolvedValue([{ ...returnedToBranchRows[0], ...row }]);
    renderWithProviders(<ReturnedToBranchModule />, { identity: exceptionReturnOperatorIdentity });
    const cell = await screen.findByText('RTB-FIXTURE-001');
    return cell.closest('tr') as HTMLElement;
  };

  it('shows both in the row, in plain words', async () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const row = await cells({ dispatch_exception_reason: 'recipient_unavailable', intake_captured_at: threeDaysAgo });
    expect(row).toHaveTextContent('Recipient unavailable');
    expect(within(row).getByText('3 days').closest('.chip')).toHaveClass('chip--warn');
  });

  it('shows a reason the catalog does not know as written', async () => {
    expect(await cells({ dispatch_exception_reason: 'lift_out_of_order' })).toHaveTextContent('lift out of order');
  });

  it('says so when the server recorded neither', async () => {
    const row = await cells({});
    expect(row).toHaveTextContent('Not recorded');
    expect(row).not.toHaveTextContent('Today');
  });

  it('counts calendar days, not blocks of 24 hours', () => {
    const now = new Date(2026, 4, 10, 1, 0);
    expect(daysAtBranch(new Date(2026, 4, 10, 0, 30).toISOString(), now)).toBe(0);
    expect(daysAtBranch(new Date(2026, 4, 9, 23, 0).toISOString(), now)).toBe(1);
    expect(daysAtBranch(new Date(2026, 4, 11).toISOString(), now)).toBe(0);
    expect(daysAtBranch('nope', now)).toBeNull();
    expect(daysAtBranch(null, now)).toBeNull();
  });
});
