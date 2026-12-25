// change-requests.test.tsx: the customer change requests beside the support cases.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as queues from '@/lib/data-source/exception-queues';
import en from '@/lib/seed-raw/i18n/areas/en/exceptions';
import ar from '@/lib/seed-raw/i18n/areas/ar/exceptions';
import { SupportCasesModule } from '@/modules/support/cases';

const text = en.changeRequests;
const open = (query = '') => window.history.pushState(null, '', `/support/cases?view=changes${query}`);
const tableRows = () => document.querySelectorAll('.dt__table tbody tr');

describe('Customer change requests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    open();
  });

  it('is reachable from the cases', async () => {
    window.history.pushState(null, '', '/support/cases');
    renderWithProviders(<SupportCasesModule />, { capabilities: ['all'] });
    fireEvent.click(await screen.findByRole('tab', { name: new RegExp(`^${text.tab}`) }));
    expect(await screen.findByTestId('change-requests-page')).toBeInTheDocument();
    expect(window.location.search).toBe('?view=changes');
  });

  it('starts with what needs review and filters by result', async () => {
    renderWithProviders(<SupportCasesModule />, { capabilities: ['all'] });
    await waitFor(() => expect(tableRows()).toHaveLength(2));
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${text.outcomes.applied}`) }));
    await waitFor(() => expect(tableRows()).toHaveLength(1));
    expect(window.location.search).toContain('request_outcome=applied');
  });

  it('compares the values and approves with the note', async () => {
    const review = vi
      .spyOn(queues, 'reviewChangeRequest')
      .mockRejectedValueOnce(new Error('capacity_exceeded'))
      .mockResolvedValueOnce({ outcome: 'applied', alreadyProcessed: false });
    open('&focus=case_examplemarket_001');
    renderWithProviders(<SupportCasesModule />, { capabilities: ['all'] });
    const panel = await screen.findByTestId('change-request-panel');
    const address = within(panel).getByRole('rowheader', { name: text.fields.raw_input }).closest('tr')!;
    expect([...address.querySelectorAll('td bdi')].map((cell) => cell.textContent)).toEqual([
      'Example Street 12, Riyadh',
      'Sample Road 4, Riyadh',
      'Example Street 12, Riyadh',
    ]);
    // Latitude and longitude are one row.
    expect(within(panel).getAllByRole('rowheader')).toHaveLength(3);

    fireEvent.change(within(panel).getByLabelText(text.note), { target: { value: ' Checked by phone ' } });
    fireEvent.click(within(panel).getByRole('button', { name: text.approve }));
    expect(await within(panel).findByText(text.refusal.capacity_exceeded)).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: text.approve }));
    await waitFor(() => expect(screen.queryByTestId('change-request-panel')).toBeNull());
    expect(review).toHaveBeenLastCalledWith('case_examplemarket_001', 'approved', 'Checked by phone');
  });

  it('opens a finished request from an old link, without a decision to make', async () => {
    open('&id=case_examplemarket_004');
    renderWithProviders(<SupportCasesModule />, { capabilities: ['all'] });
    const panel = await screen.findByTestId('change-request-panel');
    expect(within(panel).getByText(text.outcomes.applied)).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: text.approve })).toBeNull();
  });

  it('locks the decision without review permission and hides the list without read permission', async () => {
    open('&focus=case_examplemarket_002');
    const { unmount } = renderWithProviders(<SupportCasesModule />, { capabilities: ['shipments.read'] });
    const panel = await screen.findByTestId('change-request-panel');
    expect(within(panel).getByRole('button', { name: new RegExp(text.approve) })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: new RegExp(text.reject) })).toBeDisabled();
    expect(within(panel).queryByLabelText(text.note)).toBeNull();
    unmount();

    renderWithProviders(<SupportCasesModule />, { capabilities: ['support.read'] });
    expect(await screen.findByText(text.denied)).toBeInTheDocument();
    expect(screen.queryByTestId('change-request-panel')).toBeNull();
  });

  it('opens the named case in the cases view', async () => {
    window.history.pushState(null, '', '/support/cases?case=case_examplemarket_002');
    renderWithProviders(<SupportCasesModule />, { capabilities: ['all'] });
    const row = await screen.findByTestId('queue-row-case_examplemarket_002');
    await waitFor(() => expect(row).toHaveAttribute('aria-current', 'true'));
  });

  it('reads in Arabic', async () => {
    open('&focus=case_examplemarket_002');
    renderWithProviders(<SupportCasesModule />, { capabilities: ['all'], locale: 'ar' });
    const panel = await screen.findByTestId('change-request-panel');
    expect(within(panel).getByRole('button', { name: ar.changeRequests.approve })).toBeInTheDocument();
    const own = [
      ...document.querySelectorAll('.queue-tab, .dt__table thead'),
      panel.querySelector('table caption')!,
      ...panel.querySelectorAll('thead, tbody th, .sort-panel__facts, .sort-panel__actions, .sort-panel > p'),
    ];
    expect(own.flatMap((element) => findUntranslated(element))).toEqual([]);
  });
});
