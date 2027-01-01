// #2324: the Platform → Users roles tab names each role the way Platform → Access does (#2311): a seeded template by
// its shared catalog label in English and Arabic, a tenant's own role by its stored name isolated, never by the key
// alone. The role list, the Grant and Revoke accessible names, the granted and revoked toasts and the invite role
// options all use the shared helper; the grant and revoke RPCs still receive only the stored role key.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { resolveUiMessages } from '@masarx/config';
import { renderWithProviders } from '@/test/render';
import { UsersModule } from '@/modules/platform/users';
import * as api from '@/lib/api';
import * as toastStore from '@/components/toastStore';
import type { IdentityProviderMockValue } from '@/lib/identity';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-users';
import en from '@/lib/seed-raw/i18n/areas/en/platform-users';

const USERS_COPY = { en, ar };
const FSI = '\u2068';
const PDI = '\u2069';
const LAYLA_ID = 'usr_ops_admin_layla';
const writeArgs = (role_key: string) => ({
  organization_id: 'org_rashed',
  target_user_id: LAYLA_ID,
  role_key,
});
const LAYLA_EMAIL = 'layla.ops@rashed-logistics.example';
const TEMPLATE_KEY = 'fleet_manager';
const CUSTOM_KEY = 'night_lead';
const CUSTOM_NAME = 'Night Shift Lead (on-call)';

// Rows exactly as `ui_list_tenant_invitable_roles_v1` returns them
// (supabase/migrations/202606161720_console_v2_driver_invitable_role_templates_v1.sql, RETURNS TABLE): an active
// template the tenant has not provisioned yet (its seeded English name) and the tenant's own role.
const INVITABLE_ROLES = [
  {
    role_id: '5d2e8a40-2324-4000-8000-000000000001',
    organization_id: 'org_rashed',
    role_key: TEMPLATE_KEY,
    name: 'Fleet Manager',
    description: 'Fleet manager template',
    is_active: true,
  },
  {
    role_id: '5d2e8a40-2324-4000-8000-000000000002',
    organization_id: 'org_rashed',
    role_key: CUSTOM_KEY,
    name: CUSTOM_NAME,
    description: null,
    is_active: true,
  },
];

const TENANT_IDENTITY: IdentityProviderMockValue = {
  capabilities: ['users.read', 'users.manage'],
  user: { access_scope_type: 'tenant', access_scope_id: null, organization_id: 'org_rashed' },
  scope: { tenant: { id: 'org_rashed', label: 'Rashed Logistics', rank: 2 } },
};

function templateLabel(locale: 'en' | 'ar', key: string): string {
  const ui = resolveUiMessages(locale).ui as {
    resourceDetail: { values: { role_template: Record<string, string> } };
  };
  return ui.resourceDetail.values.role_template[key]!;
}

// The name in plain text (accessible name, toast): the catalog label, or the stored name isolated in Arabic.
function plainName(locale: 'en' | 'ar', key: string): string {
  if (key === TEMPLATE_KEY) return templateLabel(locale, key);
  return locale === 'ar' ? `${FSI}${CUSTOM_NAME}${PDI}` : CUSTOM_NAME;
}

function mockRoles(activeRoleKeys: string[]) {
  vi.spyOn(api, 'ui_list_tenant_invitable_roles_v1').mockResolvedValue({
    rows: INVITABLE_ROLES.map((row) => ({ ...row })),
    total: INVITABLE_ROLES.length,
  });
  const realComplete = api.ui_list_resource_complete;
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
    const result = await realComplete(resource, opts);
    if (resource !== 'user_directory') return result;
    return {
      ...result,
      rows: result.rows.map((row) =>
        String(row.id) === LAYLA_ID
          ? { ...row, active_role_count: activeRoleKeys.length, active_role_keys: activeRoleKeys }
          : row,
      ),
    };
  });
}

async function openRolesTab(locale: 'en' | 'ar') {
  const user = userEvent.setup();
  renderWithProviders(<UsersModule />, { locale, identity: TENANT_IDENTITY });
  await user.click((await screen.findByText(/Layla Bin Saeed/i)).closest('tr')!);
  const drawer = await screen.findByTestId('users-drawer');
  await user.click(within(drawer).getByTestId('users-drawer-tab-roles'));
  return user;
}

describe.each(['en', 'ar'] as const)('Users roles tab role names in %s (#2324)', (locale) => {
  const copy = USERS_COPY[locale].platformUsers;

  beforeEach(() => {
    vi.restoreAllMocks();
    toastStore.clearToasts();
    window.history.pushState(null, '', '/platform/users');
  });

  it('lists a seeded template by its catalog label and a custom role by its stored name in <bdi>, with the key beside it', async () => {
    mockRoles([]);
    await openRolesTab(locale);

    const templateRow = await screen.findByTestId(`users-role-row-${TEMPLATE_KEY}`);
    const label = templateLabel(locale, TEMPLATE_KEY);
    expect(templateRow).toHaveTextContent(`${label} · ${TEMPLATE_KEY}`);
    if (locale === 'ar') expect(templateRow).not.toHaveTextContent('Fleet Manager');

    const customRow = screen.getByTestId(`users-role-row-${CUSTOM_KEY}`);
    const custom = within(customRow).getByText(CUSTOM_NAME);
    expect(custom.tagName).toBe('BDI');
    expect(within(customRow).getByText(CUSTOM_KEY).tagName).toBe('BDI');
  });

  it.each([TEMPLATE_KEY, CUSTOM_KEY])(
    'names %s in the Grant accessible name and the granted toast, and grants by its key',
    async (key) => {
      mockRoles([]);
      const grant = vi.spyOn(api, 'grant_user_role_v1').mockResolvedValue({
        ok: true,
        target_user_id: LAYLA_ID,
        role_key: key,
        user_role_assignment_id: 'ura_test_2324',
        correlation_id: 'cor_test_2324',
        settings_resolution_id: 'srlv_test_2324',
      });
      const toast = vi.spyOn(toastStore, 'pushToast');
      const user = await openRolesTab(locale);

      const row = await screen.findByTestId(`users-role-row-${key}`);
      const name = copy.rolesTab.grantRole.replace('{role}', plainName(locale, key));
      const button = within(row).getByRole('button');
      expect(button).toHaveTextContent(copy.rolesTab.grant);
      expect(button).toHaveAttribute('aria-label', name);
      expect(button.getAttribute('aria-label')).not.toBe(copy.rolesTab.grantRole.replace('{role}', key));
      await user.click(button);

      await waitFor(() => expect(grant).toHaveBeenCalled());
      expect(grant.mock.calls[0]?.[0]).toEqual(writeArgs(key));
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          copy.usersModule.roleGrantedToast
            .replace('{email}', LAYLA_EMAIL)
            .replace('{role}', plainName(locale, key)),
          'good',
        ),
      );
    },
  );

  it.each([TEMPLATE_KEY, CUSTOM_KEY])(
    'names %s in the Revoke accessible name and the revoked toast, and revokes by its key',
    async (key) => {
      mockRoles([key]);
      const revoke = vi.spyOn(api, 'revoke_user_role_v1').mockResolvedValue({
        ok: true,
        target_user_id: LAYLA_ID,
        role_key: key,
      });
      const toast = vi.spyOn(toastStore, 'pushToast');
      const user = await openRolesTab(locale);

      const row = await screen.findByTestId(`users-role-row-${key}`);
      const name = copy.rolesTab.revokeRole.replace('{role}', plainName(locale, key));
      const button = within(row).getByRole('button');
      expect(button).toHaveTextContent(copy.rolesTab.revoke);
      expect(button).toHaveAttribute('aria-label', name);
      expect(button.getAttribute('aria-label')).not.toBe(copy.rolesTab.revokeRole.replace('{role}', key));
      await user.click(button);

      await waitFor(() => expect(revoke).toHaveBeenCalled());
      expect(revoke.mock.calls[0]?.[0]).toEqual(writeArgs(key));
      await waitFor(() =>
        expect(toast).toHaveBeenCalledWith(
          copy.usersModule.roleRevokedToast
            .replace('{email}', LAYLA_EMAIL)
            .replace('{role}', plainName(locale, key)),
          'warn',
        ),
      );
    },
  );

  it('labels invite role options by catalog label or stored name, isolated in Arabic, and keeps the key as the value', async () => {
    mockRoles([]);
    const user = userEvent.setup();
    renderWithProviders(<UsersModule />, { locale, identity: TENANT_IDENTITY });
    await user.click(await screen.findByRole('button', { name: copy.usersModule.inviteUser }));
    const form = await screen.findByTestId('tenant-user-invite-form');
    const select = form.querySelector('#invite-user-role') as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(INVITABLE_ROLES.length));
    const text = (key: string) =>
      Array.from(select.options).find((option) => option.value === key)?.textContent;
    const label = templateLabel(locale, TEMPLATE_KEY);
    if (locale === 'ar') {
      expect(text(TEMPLATE_KEY)).toBe(`${FSI}${label}${PDI} · ${FSI}${TEMPLATE_KEY}${PDI}`);
      expect(text(CUSTOM_KEY)).toBe(`${FSI}${CUSTOM_NAME}${PDI} · ${FSI}${CUSTOM_KEY}${PDI}`);
    } else {
      expect(text(TEMPLATE_KEY)).toBe(`${label} · ${TEMPLATE_KEY}`);
      expect(text(CUSTOM_KEY)).toBe(`${CUSTOM_NAME} · ${CUSTOM_KEY}`);
    }
  });
});
