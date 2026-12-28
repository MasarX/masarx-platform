// AppGuard.i18n.test.tsx: guard and route fallbacks read the active EN/AR catalog.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '../test/render';
import { AppGuard } from './AppGuard';
import { RouteError } from './RouteError';
import * as api from '@/lib/api';
import { ar } from '@/lib/seed-raw/i18n/ar';

beforeEach(() => {
  vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
  vi.spyOn(api, 'isConsoleSeedModeEnabled').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('console-v2.locale');
});

describe('fallback views in Arabic', () => {
  it('renders the sign-in guard from the Arabic catalog with rtl direction', () => {
    renderWithProviders(<AppGuard><div /></AppGuard>, {
      locale: 'ar',
      identity: { authStatus: 'unauthenticated', capabilities: [] },
    });
    expect(screen.getByRole('heading', { name: ar.guard.signInTitle })).toBeInTheDocument();
    expect(screen.getByText(ar.guard.signInHint)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: ar.guard.signIn })).toBeInTheDocument();
    expect(document.documentElement.dir).toBe('rtl');
  });

  it('renders the route error fallback from the Arabic catalog without leaking raw error messages', () => {
    const correlationId = '550e8400-e29b-41d4-a716-446655440627';
    const routeErr = Object.assign(
      new Error('SQL failure Bearer secret-token-999 for customer@example.test'),
      { correlation_id: correlationId },
    );
    const { container } = renderWithProviders(<RouteError error={routeErr} reset={() => {}} />, { locale: 'ar' });
    const wrapper = container.querySelector('.page');
    expect(wrapper).toHaveAttribute('dir', 'rtl');
    expect(wrapper).toHaveAttribute('lang', 'ar');
    expect(screen.getByRole('heading', { name: ar.route.errorTitle })).toBeInTheDocument();
    expect(screen.getByText(new RegExp(ar.route.errorHint))).toBeInTheDocument();
    expect(screen.getByText(correlationId).tagName).toBe('BDI');
    expect(container.textContent).not.toContain('secret-token-999');
    expect(container.textContent).not.toContain('customer@example.test');
    expect(screen.getByRole('button', { name: ar.common.retry })).toBeInTheDocument();
  });
});
