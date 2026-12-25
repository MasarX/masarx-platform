// cases-queue.test.tsx: queue views with counts, bulk selection and the answer time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { I18nProvider } from '@/lib/i18n';
import * as apiMod from '@/lib/api';
import { SupportCasesModule } from '@/modules/support/cases';
import { SlaClock } from '@/modules/support/sla-clock';

const NOW = new Date('2026-04-26T12:00:00Z');

function clock(dueAt: string | null, locale: 'en' | 'ar' = 'en') {
  localStorage.setItem('console-v2.locale', locale);
  return render(
    <I18nProvider>
      <SlaClock dueAt={dueAt} now={NOW} />
    </I18nProvider>,
  );
}

describe('support queue', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubEnv('VITE_USE_SEED', 'true');
    window.history.pushState(null, '', '/support/cases');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('shows each filter as a view whose count matches its rows', async () => {
    const user = userEvent.setup();
    renderWithProviders(<SupportCasesModule />, { locale: 'en', capabilities: ['all'] });
    const views = await screen.findByRole('group', { name: 'Queue filters' });
    const queue = screen.getByTestId('support-queue-list');
    const tabs = within(views).getAllByRole('button');
    expect(tabs).toHaveLength(7);
    for (const tab of tabs) {
      await user.click(tab);
      expect(tab).toHaveAttribute('aria-pressed', 'true');
      const count = Number(tab.querySelector('bdi')?.textContent);
      expect(queue.querySelectorAll('[data-testid^="queue-row-"]')).toHaveLength(count);
    }
  });

  it('assigns only the ticked cases', async () => {
    const user = userEvent.setup();
    const assign = vi.spyOn(apiMod, 'bulk_assign_support_cases_v1').mockResolvedValue({ ok: true } as never);
    renderWithProviders(<SupportCasesModule />, { locale: 'en', capabilities: ['all'] });
    const bulk = await screen.findByRole('button', { name: /Bulk assign/ });
    expect(bulk).toBeDisabled();
    expect(screen.getByRole('button', { name: /Bulk resolve/ })).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: 'Select COD amount disputed by recipient' }));
    await user.click(bulk);
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(assign.mock.calls[0]?.[0]).toMatchObject({ support_case_ids: ['case_examplemarket_002'] });
    await waitFor(() => expect(bulk).toBeDisabled());
  });

  it('leaves out a ticked case once the view hides it', async () => {
    const user = userEvent.setup();
    renderWithProviders(<SupportCasesModule />, { locale: 'en', capabilities: ['all'] });
    const views = within(await screen.findByRole('group', { name: 'Queue filters' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select COD amount disputed by recipient' }));
    const resolve = screen.getByRole('button', { name: /Bulk resolve/ });
    expect(resolve).toBeEnabled();
    await user.click(views.getByRole('button', { name: /^Resolved/ }));
    expect(resolve).toBeDisabled();
  });

  it('offers no selection without the write permission', async () => {
    renderWithProviders(<SupportCasesModule />, { locale: 'en', capabilities: ['support.read'] });
    await screen.findByTestId('support-queue-list');
    expect(screen.queryByRole('checkbox', { name: /open cases in this view/ })).not.toBeInTheDocument();
  });
});

describe('SlaClock', () => {
  it.each([
    ['2026-04-26T12:41:00Z', '41 min left'],
    ['2026-04-26T10:00:00Z', '2 hr late'],
    // Never thousands of minutes for an old case.
    ['2025-08-26T12:00:00Z', '243 days late'],
  ])('shows %s as "%s"', (dueAt, text) => {
    clock(dueAt);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('uses Arabic units and stays empty without a due time', () => {
    const { container } = clock('2026-04-26T10:00:00Z', 'ar');
    expect(container.textContent).toMatch(/متأخر/);
    expect(container.textContent).not.toMatch(/[a-z]/i);
    expect(clock(null).container.textContent).toBe('');
  });
});
