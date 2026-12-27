// reschedule-proposal.test.tsx: accepting a driver's proposed delivery date.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as source from '@/lib/data-source/field-operations';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { RescheduleProposal } from './reschedule-proposal';

const TASK = {
  id: 'task-1',
  metadata: { proposal_kind: 'route_stop_reschedule_v1', proposed_slot_date: '2027-01-12' },
};
const CAPS = ['tasks.read', 'shipments.write'];

describe('RescheduleProposal', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('accepts the proposal and shows a refusal in plain words', async () => {
    const user = userEvent.setup();
    const accept = vi
      .spyOn(source, 'acceptRouteStopReschedule')
      .mockRejectedValueOnce(new Error('route_stop_reschedule_accept_conflict'))
      .mockResolvedValueOnce({ slotDate: '2027-01-12' });
    renderWithProviders(<RescheduleProposal task={TASK} />, { capabilities: CAPS });
    expect(screen.getByText(/Proposed date:/)).toHaveTextContent(/12/);
    const button = screen.getByRole('button', { name: 'Accept new date' });
    await user.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('The stop or the proposal has changed.');
    await user.click(button);
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(accept.mock.calls.map(([id]) => id)).toEqual(['task-1', 'task-1']);
  });

  it('locks without shipments.write and stays out of other tasks', () => {
    const { unmount } = renderWithProviders(<RescheduleProposal task={TASK} />, {
      capabilities: ['tasks.read'],
    });
    expect(screen.getByRole('button', { name: /Accept new date/ })).toBeDisabled();
    unmount();
    renderWithProviders(<RescheduleProposal task={{ id: 'task-2', metadata: {} }} />, { capabilities: CAPS });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('reads in Arabic', () => {
    renderWithProviders(<RescheduleProposal task={TASK} />, { capabilities: CAPS, locale: 'ar' });
    expect(findUntranslated(screen.getByRole('region'))).toEqual([]);
  });
});
