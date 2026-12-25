// #2261: the top bar and the user menu name the signed-in role as its user_type lookup row or the shared lookup-value
// catalog names it, in English and Arabic, in the text font, or the translated "Team member" fallback; never the raw
// role key.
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

// A seeded row as the migrations write it: an English label only, no label_ar.
const SEEDED_ROW = { value: 'fleet_manager', label: 'Fleet Manager' };
// A role added later as a governed lookup row, with no entry in the shared catalog, with and without an Arabic label.
const LOOKUP_ONLY_ROW = {
  value: 'warehouse_lead',
  label: 'Warehouse Lead',
  metadata: { label_ar: 'قائد المستودع' },
};
const LOOKUP_ONLY_ENGLISH_ROW = { value: 'warehouse_assistant', label: 'Warehouse Assistant' };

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

// The seed user_type rows name ops_admin; dispatcher has no seed row, so the shared catalog names it.
const CASES = [
  ['en', 'ops_admin', 'Ops Admin'],
  ['ar', 'ops_admin', 'مسؤول العمليات'],
  ['en', 'dispatcher', 'Dispatcher'],
  ['ar', 'dispatcher', 'منسق التوزيع'],
  ['en', 'warehouse_lead', 'Warehouse Lead'],
  ['ar', 'warehouse_lead', 'قائد المستودع'],
  ['en', 'fleet_manager', 'Fleet Manager'],
  ['ar', 'fleet_manager', 'مدير الأسطول'],
  // A row with no Arabic name reads as the translated fallback in Arabic, never as English text.
  ['en', 'warehouse_assistant', 'Warehouse Assistant'],
  ['ar', 'warehouse_assistant', 'عضو الفريق'],
  // No lookup row and no catalog entry, so the translated fallback.
  ['en', 'tenant_operator', 'Team member'],
  ['ar', 'tenant_operator', 'عضو الفريق'],
] as const;

describe('signed-in role label (#2261)', () => {
  beforeEach(() => {
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockResolvedValue(undefined);
    const seedLookups = api.getLookups;
    vi.spyOn(api, 'getLookups').mockImplementation((category: string) =>
      category === 'user_type'
        ? [...seedLookups(category), SEEDED_ROW, LOOKUP_ONLY_ROW, LOOKUP_ONLY_ENGLISH_ROW]
        : seedLookups(category),
    );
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

  it.each(CASES)('user menu in %s shows %s as %s', async (locale, role, label) => {
    renderWithProviders(<UserMenuDrawer open onClose={() => {}} />, {
      locale,
      identity: identityWithRole(role),
    });

    const roleWrapper = await screen.findByTestId('user-menu-role');
    expect(roleWrapper).toHaveTextContent(label);
    expect(roleWrapper).not.toHaveTextContent(role);
  });
});
