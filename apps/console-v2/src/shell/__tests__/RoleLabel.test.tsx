// #2261: the top bar and the user menu name the signed-in role by its shared catalog label in English and Arabic, in
// the text font, or the translated "Team member" fallback; never the raw role key.
import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    useLocation: () => ({ pathname: '/', search: '' }),
    useRouter: () => ({ navigate: vi.fn() }),
  };
});

import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import type { IdentityProviderMockValue } from '@/lib/identity';
import { Topbar } from '../Topbar';
import { UserMenuDrawer } from '../UserMenuDrawer';

function identityWithRole(role: string): IdentityProviderMockValue {
  return {
    capabilities: ['all'],
    user: {
      name: 'Test Operator',
      initials: 'TO',
      email: 'operator@example.test',
      role,
      access_scope_type: 'tenant',
      access_scope_id: null,
      organization_id: 'org_test',
    },
    scope: { tenant: { id: 'org_test', label: 'Test Logistics', rank: 2 } },
  };
}

const CASES = [
  ['en', 'dispatcher', 'Dispatcher'],
  ['ar', 'dispatcher', 'منسق التوزيع'],
  ['en', 'tenant_integrations_approver', 'Team member'],
  ['ar', 'tenant_integrations_approver', 'عضو الفريق'],
] as const;

describe('signed-in role label (#2261)', () => {
  beforeEach(() => {
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(CASES)('top bar in %s shows %s as %s in the text font', (locale, role, label) => {
    const { container } = renderWithProviders(<Topbar />, { locale, identity: identityWithRole(role) });

    const roleText = container.querySelector('.brand-role');
    expect(roleText?.textContent).toBe(label);
    expect(roleText).not.toHaveClass('mono');
    expect(roleText).not.toHaveAttribute('dir');
  });

  it.each(CASES)('user menu in %s shows %s as %s', (locale, role, label) => {
    renderWithProviders(<UserMenuDrawer open onClose={() => {}} />, {
      locale,
      identity: identityWithRole(role),
    });

    const roleWrapper = screen.getByTestId('user-menu-role');
    expect(roleWrapper).toHaveTextContent(label);
    expect(roleWrapper).not.toHaveTextContent(role);
  });
});
