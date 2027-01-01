import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { IdentityProvider } from '@/lib/identity';
import * as api from '@/lib/api';
import { AccessModule } from '../access';
import { UsersModule } from '../users';

const org = '00000000-0000-4000-8000-000000000011';
const node = '00000000-0000-4000-8000-000000000012';
const sibling = '00000000-0000-4000-8000-000000000013';
const assignment = '00000000-0000-4000-8000-000000000014';
const person = {
  organization_id: org,
  id: 'usr_test',
  full_name: 'Test Operator',
  email: 'ops@example.test',
  status: 'active',
};
const role = { organization_id: org, id: 'role_test', key: 'finance', name: 'Finance', is_active: true };
const tenant = { id: org, nodeId: node, scopeKey: 'hierarchy:' + node, rank: 2 as const };

function fixture(active: string | null = null, type = 'branch') {
  const assignments = active
    ? [
        {
          id: assignment,
          scope_node_id: active,
          role_key: role.key,
          organization_id: org,
          user_id: person.id,
          role_id: role.id,
          revoked_at: null,
        },
      ]
    : [];
  const data: Record<string, unknown[]> = {
    hierarchy_nodes: [
      {
        id: node,
        organization_id: org,
        is_active: true,
        node_type: type,
        label_en: 'East',
        label_ar: 'الشرق',
      },
    ],
    users: [person],
    user_directory: [{ ...person, active_role_keys: ['finance'], active_role_assignments: assignments }],
    rbac_user_role_assignments: assignments,
    rbac_roles: [role],
  };
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (key) => {
    const rows = data[key] ?? [];
    return { rows: rows as never[], total: rows.length, page: 0, page_size: rows.length };
  });
  vi.spyOn(api, 'ui_list_tenant_invitable_roles_v1').mockResolvedValue({
    rows: [{ ...role, role_id: role.id, role_key: role.key, description: null }],
    total: 1,
  });
}

function surface(selection: typeof tenant, access = false) {
  const capabilities = access
    ? ['access_policy.read', 'access_policy.approve']
    : ['users.read', 'users.manage'];
  return (
    <IdentityProvider
      mockValue={{
        user: { access_scope_type: 'platform', organization_id: org },
        scope: { tenant: selection },
        capabilities,
      }}
    >
      {access ? <AccessModule /> : <UsersModule />}
    </IdentityProvider>
  );
}

async function openRoles(selection = tenant, locale: 'en' | 'ar' = 'en') {
  const rendered = renderWithProviders(surface(selection), { locale });
  fireEvent.click((await screen.findByText(person.full_name)).closest('tr')!);
  fireEvent.click(await screen.findByTestId('users-drawer-tab-roles'));
  return rendered;
}

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(['en', 'ar'] as const)(
  'grants only the selected node in %s despite the directory rollup',
  async (locale) => {
    fixture();
    const grant = vi.spyOn(api, 'grant_user_role_v1').mockRejectedValue(new Error('denied'));
    const { rerender } = await openRoles(tenant, locale);
    const roles = await screen.findByTestId('users-drawer-roles');
    expect(roles).toHaveTextContent(
      locale === 'en' ? 'Hierarchy node · East' : 'عقدة الهيكل التنظيمي · الشرق',
    );
    const action = within(await screen.findByTestId('users-role-row-finance')).getByRole('button');
    expect(action).toHaveAccessibleName(locale === 'en' ? /East/ : /الشرق/);
    fireEvent.click(action);
    await waitFor(() =>
      expect(grant).toHaveBeenCalledWith({
        target_user_id: person.id,
        role_key: role.key,
        organization_id: org,
        scope_node_id: node,
      }),
    );
    rerender(surface({ ...tenant, id: sibling }));
    expect(screen.queryByTestId('users-drawer-roles')).toBeNull();
  },
);

it('keeps the organization control unscoped even when the picker supplied a root node ID', async () => {
  fixture(null, 'org');
  const grant = vi.spyOn(api, 'grant_user_role_v1').mockRejectedValue(new Error('denied'));
  await openRoles({ ...tenant, scopeKey: 'organization:' + org });
  expect(await screen.findByTestId('users-drawer-roles')).toHaveTextContent('Entire organization · East');
  fireEvent.click(within(await screen.findByTestId('users-role-row-finance')).getByRole('button'));
  await waitFor(() => expect(grant).toHaveBeenCalledWith({ target_user_id: person.id, role_key: role.key }));
});

it('revokes the exact user assignment by role key', async () => {
  fixture(node);
  const revoke = vi.spyOn(api, 'revoke_user_role_v1').mockRejectedValue(new Error('denied'));
  await openRoles();
  fireEvent.click(within(await screen.findByTestId('users-role-row-finance')).getByRole('button'));
  await waitFor(() =>
    expect(revoke).toHaveBeenCalledWith({
      target_user_id: person.id,
      role_key: role.key,
      organization_id: org,
      scope_node_id: node,
      assignment_id: assignment,
    }),
  );
});

it('does not offer to revoke or replace a sibling assignment', async () => {
  fixture(sibling);
  await openRoles();
  const row = await screen.findByTestId('users-role-row-finance');
  expect(row).toHaveTextContent('Already assigned in another scope');
  expect(within(row).getByRole('button')).toBeDisabled();
});

it.each([
  { ...tenant, scopeKey: 'hierarchy:' + sibling },
  { ...tenant, nodeId: sibling, scopeKey: 'hierarchy:' + sibling },
  { ...tenant, scopeKey: 'organization:' + org },
])('blocks stale or conflicting selections %j', async (selection) => {
  fixture();
  await openRoles(selection);
  expect(await screen.findByText(/Select an active organization/)).toBeVisible();
  expect(screen.queryByTestId('users-role-row-finance')).toBeNull();
});

it('grants by role ID and discards the captured dialog on switch', async () => {
  fixture();
  const grant = vi.spyOn(api, 'rbac_grant_role_v1').mockRejectedValue(new Error('denied'));
  const { rerender } = renderWithProviders(surface(tenant, true));
  fireEvent.click(await screen.findByTestId('access-tab-assignments'));
  const button = within(await screen.findByTestId('rbac-grant-role-btn')).getByRole('button');
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await screen.findByTestId('rbac-grant-modal-body')).toHaveTextContent('Hierarchy node · East');
  fireEvent.click(screen.getByRole('button', { name: 'Grant' }));
  await waitFor(() =>
    expect(grant).toHaveBeenCalledWith({
      organization_id: org,
      user_id: person.id,
      role_id: role.id,
      scope_node_id: node,
    }),
  );
  rerender(surface({ ...tenant, id: sibling }, true));
  expect(screen.queryByTestId('rbac-grant-modal-body')).toBeNull();
});

it('confirms the node, assignment and operator reason in the role drawer', async () => {
  fixture(node);
  const revoke = vi.spyOn(api, 'rbac_revoke_role_v1').mockRejectedValue(new Error('denied'));
  renderWithProviders(surface(tenant, true));
  fireEvent.click(await screen.findByTestId('access-tab-roles'));
  fireEvent.click((await screen.findAllByText(/^finance$/))[0]);
  const list = await screen.findByTestId('rbac-role-drawer-assignees');
  fireEvent.click(within(list).getByRole('button', { name: 'Revoke' }));
  expect(await screen.findByTestId('rbac-revoke-modal-body')).toHaveTextContent('Hierarchy node · East');
  fireEvent.change(screen.getByTestId('rbac-revoke-reason'), { target: { value: 'Rotation' } });
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  await waitFor(() =>
    expect(revoke).toHaveBeenCalledWith({
      organization_id: org,
      scope_node_id: node,
      assignment_id: assignment,
      role_id: role.id,
      user_id: person.id,
      reason: 'Rotation',
    }),
  );
});
