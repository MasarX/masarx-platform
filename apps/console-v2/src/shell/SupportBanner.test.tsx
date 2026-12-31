// SupportBanner.test.tsx: the support visit notice, and the sign-in state of a blocked organization.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import * as tenants from '@/lib/data-source/tenants';
import { normalizeUiMePayload } from '@/lib/auth';
import { renderWithProviders } from '@/test/render';
import { AppGuard } from './AppGuard';
import { SupportBanner } from './SupportBanner';

const visit = (ms: number) => ({
  id: 'sup_1',
  organization_id: 'org_1',
  organization_name: 'Najd Couriers',
  expires_at: new Date(Date.now() + ms).toISOString(),
  allow_changes: false,
});

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(api, 'isConsoleSeedModeEnabled').mockReturnValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SupportBanner', () => {
  it('stays away outside a support visit', () => {
    renderWithProviders(<SupportBanner />, { capabilities: [] });
    expect(screen.queryByTestId('support-banner')).toBeNull();
  });

  it('names the organization and ends the visit', async () => {
    const refreshSession = vi.fn(async () => {});
    const end = vi.spyOn(tenants, 'support_access_end_v1').mockResolvedValue({ ok: true } as never);
    renderWithProviders(<SupportBanner />, {
      identity: { supportSession: visit(3_600_000), refreshSession },
    });
    expect(screen.getByTestId('support-banner')).toHaveTextContent('Support access to Najd Couriers until');
    expect(screen.getByTestId('support-banner')).toHaveTextContent('View only');
    await userEvent.click(screen.getByRole('button', { name: 'End' }));
    await waitFor(() => expect(refreshSession).toHaveBeenCalledTimes(1));
    expect(end.mock.calls[0]?.[0]).toBe('sup_1');
  });

  it('reloads the identity when the time ends', async () => {
    vi.useFakeTimers();
    const refreshSession = vi.fn(async () => {});
    renderWithProviders(<SupportBanner />, { identity: { supportSession: visit(60_000), refreshSession } });
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(refreshSession).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(refreshSession).toHaveBeenCalled();
  });

  it('is in Arabic', () => {
    renderWithProviders(<SupportBanner />, { locale: 'ar', identity: { supportSession: visit(3_600_000) } });
    expect(screen.getByRole('region', { name: 'وصول الدعم' })).toHaveTextContent('Najd Couriers');
  });

  it('reads the visit from the identity payload', () => {
    const payload = {
      user: { id: 'u1', email: 'a@example.test' },
      org: { id: 'org_1', name: 'Najd Couriers' },
      access_scope: { scope_type: 'tenant', scope_id: null },
    };
    const session = visit(1_000);
    expect(normalizeUiMePayload({ ...payload, support_session: session }).supportSession).toEqual(session);
    expect(normalizeUiMePayload(payload).supportSession).toBeNull();
  });

  it.each([
    ['en', 'MasarX support (Support operator)', 'End support access'],
    ['ar', 'دعم مَسار إكس (Support operator)', 'إنهاء وصول الدعم'],
  ] as const)('names the operator and revokes access in %s', async (locale, message, button) => {
    vi.spyOn(tenants, 'ui_tenant_support_alert_v1')
      .mockResolvedValue({ active: false })
      .mockResolvedValueOnce({
        active: true,
        staff_name: 'Support operator',
      });
    const revoke = vi
      .spyOn(tenants, 'support_access_revoke_v1')
      .mockResolvedValue({ ok: true, sessions_ended: 1 });
    const refreshSession = vi.fn(async () => {});
    renderWithProviders(<SupportBanner />, {
      locale,
      identity: {
        user: { access_scope_type: 'tenant', organization_id: 'org_1' },
        scope: {},
        refreshSession,
      },
    });
    const alert = await screen.findByTestId('support-access-tenant-alert');
    expect(alert).toHaveTextContent(message);
    expect(alert.querySelector('bdi')).toHaveTextContent('Support operator');
    expect(alert).not.toHaveTextContent('{name}');
    await userEvent.click(screen.getByRole('button', { name: button }));
    await waitFor(() => expect(alert).not.toBeInTheDocument());
    expect(revoke).toHaveBeenCalledWith('org_1');
  });

  it('renders the tenant alert in Arabic with RTL direction', async () => {
    vi.spyOn(tenants, 'ui_tenant_support_alert_v1').mockResolvedValue({ active: true });
    renderWithProviders(<SupportBanner />, {
      locale: 'ar',
      identity: { user: { access_scope_type: 'tenant', organization_id: 'org_1' } },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('دعم مَسار إكس');
    expect(alert).toHaveTextContent('فريق الدعم');
    expect(alert.closest('[dir="rtl"]') ?? document.documentElement).toHaveAttribute('dir', 'rtl');
  });
});

describe('AppGuard for a blocked organization', () => {
  it.each([
    ['organization_suspended', 'en', 'Your organization is suspended', 'Sign out'],
    ['organization_closed', 'en', 'Your organization is closed', 'Sign out'],
    ['organization_suspended', 'ar', 'منظّمتك موقوفة', 'تسجيل الخروج'],
  ] as const)('explains %s in %s', (code, locale, title, signOut) => {
    renderWithProviders(<AppGuard>content</AppGuard>, {
      locale,
      identity: { authStatus: 'error', authError: `ui_me_v1: ${code}` },
    });
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: signOut })).toBeInTheDocument();
    expect(screen.queryByText('content')).toBeNull();
  });
});
