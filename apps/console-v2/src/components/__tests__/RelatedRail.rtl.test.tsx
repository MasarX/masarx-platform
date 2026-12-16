// RelatedRail.rtl.test.tsx — verifies Radix Tabs in RelatedRail follow active EN/AR direction (#2490).
import { afterEach, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { useI18n } from '@/lib/i18n';
import { RelatedRail, type RelatedTab } from '../RelatedRail';

const tabs: RelatedTab[] = [
  { id: 'details', label: 'التفاصيل', count: 1, render: () => <p>سجل الشحنة</p> },
  { id: 'events', label: 'الأحداث', count: 2, render: () => <p>تحديثات المسار</p> },
];

function LocaleToggleRail() {
  const { toggleLocale } = useI18n();
  return (
    <>
      <button type="button" onClick={toggleLocale}>
        Switch language
      </button>
      <RelatedRail tabs={tabs} defaultTab="details" />
    </>
  );
}

afterEach(() => {
  localStorage.removeItem('console-v2.locale');
  document.documentElement.dir = 'ltr';
});

describe('RelatedRail RTL direction (#2490)', () => {
  it('sets dir="rtl" on the Radix Tabs root and keeps tabpanel inside RTL in Arabic', async () => {
    renderWithProviders(<RelatedRail tabs={tabs} defaultTab="details" />, { locale: 'ar' });
    await waitFor(() => expect(screen.getByText('سجل الشحنة')).toBeInTheDocument());

    const tabsRoot = screen.getByRole('tablist').parentElement;
    const tabpanel = screen.getByRole('tabpanel');

    expect(tabsRoot).toHaveAttribute('dir', 'rtl');
    expect(tabpanel.closest('[dir]')).toBe(tabsRoot);
    expect(tabpanel.closest('[dir="ltr"]')).toBeNull();
  });

  it('sets dir="ltr" on the Radix Tabs root in English', async () => {
    renderWithProviders(<RelatedRail tabs={tabs} defaultTab="details" />, { locale: 'en' });
    await waitFor(() => expect(screen.getByText('سجل الشحنة')).toBeInTheDocument());

    const tabsRoot = screen.getByRole('tablist').parentElement;
    expect(tabsRoot).toHaveAttribute('dir', 'ltr');
  });

  it('updates Radix Tabs root direction dynamically when locale toggles EN <-> AR', async () => {
    const user = userEvent.setup();
    renderWithProviders(<LocaleToggleRail />, { locale: 'en' });
    await waitFor(() => expect(screen.getByText('سجل الشحنة')).toBeInTheDocument());

    const tabsRoot = screen.getByRole('tablist').parentElement;
    expect(tabsRoot).toHaveAttribute('dir', 'ltr');

    await user.click(screen.getByRole('button', { name: 'Switch language' }));
    await waitFor(() => expect(tabsRoot).toHaveAttribute('dir', 'rtl'));
  });
});
