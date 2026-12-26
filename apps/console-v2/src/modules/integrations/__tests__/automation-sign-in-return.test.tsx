import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import * as toasts from '@/components/toastStore';
import * as marketplace from '@/lib/data-source/automation-marketplace';
import { captureProviderReturn } from '@/lib/integration-sign-in-return';
import en from '@/lib/seed-raw/i18n/areas/en/automation-marketplace';
import ar from '@/lib/seed-raw/i18n/areas/ar/automation-marketplace';
import { AutomationSignInReturn } from '@/modules/integrations/automation-sign-in-return';
import { renderWithProviders } from '@/test/render';

const navigate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useNavigate: () => navigate,
}));

function open(search: string, locale: 'en' | 'ar' = 'en') {
  window.history.replaceState(null, '', `/api/automation-marketplace/oauth/callback${search}`);
  captureProviderReturn();
  renderWithProviders(
    <StrictMode>
      <AutomationSignInReturn />
    </StrictMode>,
    { locale, capabilities: ['all'] },
  );
}

beforeEach(() => {
  navigate.mockClear();
});
afterEach(() => vi.restoreAllMocks());

// First: the page keeps the one request it made for as long as the document lives.
it('does not call the server when no code came back', async () => {
  const finish = vi.spyOn(marketplace, 'finishSignIn');
  open('');
  expect(await screen.findByText(en.automationMarketplace.errors.signInExpired)).toBeInTheDocument();
  expect(finish).not.toHaveBeenCalled();
});

it('uses the code once and opens the connection', async () => {
  const finish = vi
    .spyOn(marketplace, 'finishSignIn')
    .mockResolvedValue({ connectionId: 'icn_mail', connected: true });
  open('?state=s&code=c');
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledWith({
      to: '/integrations/automation',
      search: { view: 'connections', focus: 'icn_mail' },
      replace: true,
    }),
  );
  expect(finish.mock.calls).toEqual([[{ state: 's', code: 'c' }]]);
  expect(window.location.search).toBe('');
});

it.each([
  [true, 'signInKept'],
  [false, 'signInAgain'],
] as const)(
  'says whether the connection still works after a cancelled sign-in: %s',
  async (stillWorks, key) => {
    vi.spyOn(marketplace, 'finishSignIn').mockResolvedValue({
      connectionId: 'icn_mail',
      connected: false,
      stillWorks,
    });
    const toast = vi.spyOn(toasts, 'pushToast');
    open('?state=s&error=access_denied');
    await waitFor(() => expect(toast).toHaveBeenCalledWith(en.automationMarketplace.connection[key], 'warn'));
  },
);

it('explains an expired sign-in in Arabic', async () => {
  vi.spyOn(marketplace, 'finishSignIn').mockRejectedValue(new marketplace.MarketplaceError('signInExpired'));
  open('?state=s&code=c', 'ar');
  expect(await screen.findByText(ar.automationMarketplace.errors.signInExpired)).toBeInTheDocument();
  expect(navigate).not.toHaveBeenCalled();
});
