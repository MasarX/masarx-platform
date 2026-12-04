// Expired chip copy through the shared relative-time rule (#1453): the app
// language, and from 7 days on a date in the display time zone. Expected text is
// written by hand; it is never built from Intl, the rule or a catalog.
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, TenantTimeZoneSync, useI18n } from '@/lib/i18n';
import { IdentityProvider } from '@/lib/identity';
import { ExpiryChip } from './ExpiryChip';

const { resolveSettings } = vi.hoisted(() => ({ resolveSettings: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), resolveSettings }));

const DAY = 86_400_000;
const NOW = Date.parse('2026-04-26T12:00:00Z');
// 11:00 UTC on 16 April is 01:00 on 17 April at +14:00, so the date shows which zone was used.
const TEN_DAYS_AGO = '2026-04-16T11:00:00Z';
const THRESHOLDS = { warn: 30, danger: 7 };

function Zone() {
  return <span data-testid="zone">{useI18n().timeZone}</span>;
}

function renderChip(expiresAt: string, locale: 'en' | 'ar', zone: string) {
  localStorage.setItem('console-v2.locale', locale);
  resolveSettings.mockResolvedValue({ value: { iana: zone } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (children: ReactNode) => (
    <QueryClientProvider client={client}>
      <I18nProvider>
        <IdentityProvider mockValue={{ authStatus: 'authenticated', scope: { tenant: { id: 'org-synthetic-tz', rank: 2 } } }}>
          <TenantTimeZoneSync />
          {children}
        </IdentityProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
  return render(wrap(<><Zone /><ExpiryChip expiresAt={expiresAt} thresholds={THRESHOLDS} now={new Date(NOW)} /></>));
}

describe('ExpiryChip expired copy', () => {
  beforeEach(() => resolveSettings.mockReset());

  it.each([
    ['en', 'Expired 3d ago'],
    ['ar', 'انتهى قبل 3 أيام'],
  ] as const)('%s: an expiry 3 days ago reads relative', async (locale, text) => {
    renderChip(new Date(NOW - 3 * DAY).toISOString(), locale, 'UTC');
    await waitFor(() => expect(screen.getByText(text).className).toMatch(/chip--danger/));
  });

  it.each([
    ['en', 'Expired 1h ago'],
    ['ar', 'انتهى قبل ساعة واحدة'],
  ] as const)('%s: an expiry 1 hour ago reads expired, never "Expires today"', async (locale, text) => {
    renderChip(new Date(NOW - 3_600_000).toISOString(), locale, 'UTC');
    await waitFor(() => expect(screen.getByText(text).className).toMatch(/chip--danger/));
    expect(screen.queryByText(/Expires today/)).toBeNull();
  });

  it('en: an expiry 1 hour ahead has not expired yet', async () => {
    renderChip(new Date(NOW + 3_600_000).toISOString(), 'en', 'UTC');
    await waitFor(() => expect(screen.getByText('Expires in 1 day').className).toMatch(/chip--danger/));
    expect(screen.queryByText(/^Expired/)).toBeNull();
  });

  it.each([
    ['en', 'UTC', 'Expired Apr 16, 2026'],
    ['en', 'Pacific/Kiritimati', 'Expired Apr 17, 2026'],
    ['ar', 'UTC', 'انتهى 16 أبريل 2026'],
    ['ar', 'Pacific/Kiritimati', 'انتهى 17 أبريل 2026'],
  ] as const)('%s in %s: an expiry 10 days ago shows its date in the display time zone', async (locale, zone, text) => {
    renderChip(TEN_DAYS_AGO, locale, zone);
    await waitFor(() => expect(screen.getByTestId('zone').textContent).toBe(zone));
    expect(screen.getByText(text).className).toMatch(/chip--danger/);
  });
});
