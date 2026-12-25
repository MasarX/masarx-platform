// The table on Access control: which role may do what, and why.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccessModule } from '@/modules/platform/access';
import { buildMatrixRoles, decideAccess, matrixPermissions } from '@/modules/platform/access-matrix';
import * as api from '@/lib/api';
import * as queries from '@/lib/queries';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-access';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';

const SCOPE = { type: 'tenant', id: 'org_example' };
const ROLES = [
  { id: 'r_ops', key: 'ops_admin', name: 'Ops Admin', is_active: true, organization_id: 'org_example' },
  { id: 'r_fin', key: 'finance', name: 'Finance', is_active: true, organization_id: 'org_example' },
  { id: 'r_old', key: 'old_role', name: 'Old role', is_active: false, organization_id: 'org_example' },
];
const PERMISSIONS = [
  { id: 'p1', role_id: 'r_fin', permission_value: 'shipments.read', granted_at: '2026-05-01T09:00:00.000Z' },
  { id: 'p2', role_id: 'r_fin', permission_value: 'refunds.write', granted_at: '2026-05-01T09:00:00.000Z' },
];
const POLICY = {
  capabilities: [{ key: 'shipments.read' }, { key: 'shipments.write' }, { key: 'refunds.write' }],
  roles: [
    { key: 'ops_admin', capability_keys: ['shipments.*'] },
    { key: 'finance', capability_keys: ['shipments.read'] },
  ],
  resource_map: {},
  denies: [] as Array<Record<string, unknown>>,
};
const PEOPLE = [
  {
    id: 'u1',
    email: 'huda@example.com',
    full_name: 'Huda Example',
    access_scope_type: 'tenant',
    access_scope_id: null,
  },
];

function mockReads(denies: Array<Record<string, unknown>> = []) {
  vi.spyOn(queries, 'useResolveAccessPolicy').mockReturnValue({
    data: {
      policy: { ...POLICY, denies },
      scope_type: 'tenant',
      scope_id: 'org_example',
      scope_path: [
        { scope_type: 'tenant', scope_id: 'org_example' },
        { scope_type: 'global', scope_id: null },
      ],
    },
    isLoading: false,
  } as unknown as ReturnType<typeof queries.useResolveAccessPolicy>);
  const rows: Record<string, Array<Record<string, unknown>>> = {
    rbac_roles: ROLES,
    rbac_role_permissions: PERMISSIONS,
    rbac_user_role_assignments: [
      { id: 'a1', role_id: 'r_fin', role_key: 'finance', user_full_name: 'Huda Example', revoked_at: null },
      {
        id: 'a2',
        role_id: 'r_fin',
        role_key: 'finance',
        user_full_name: 'Left Example',
        revoked_at: '2026-06-01T00:00:00Z',
      },
    ],
    capability_grant_requests: [{ id: 'g1', capability_key: 'refunds.write', status: 'pending' }],
    users: PEOPLE,
  };
  const list = async (key: string) => {
    const found = rows[key] ?? [];
    return { rows: found, total: found.length, page: 0, page_size: 500 } as unknown as Awaited<
      ReturnType<typeof api.ui_list_resource_v1>
    >;
  };
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(list);
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(
    list as unknown as typeof api.ui_list_resource_complete,
  );
}

function renderAccess(locale: 'en' | 'ar' = 'en') {
  return renderWithProviders(<AccessModule />, {
    locale,
    identity: {
      capabilities: ['access_policy.read'],
      user: { access_scope_type: 'platform', organization_id: 'org_platform' },
      scope: { tenant: { id: 'org_example', label: 'Example Delivery', rank: 2 } },
    },
  });
}

describe('decideAccess', () => {
  const roles = buildMatrixRoles(ROLES, PERMISSIONS, POLICY.roles);
  const finance = roles.find((role) => role.key === 'finance')!;
  const ops = roles.find((role) => role.key === 'ops_admin')!;

  it('follows the server: policy rules and wildcards allow, a grant alone does not', () => {
    expect(decideAccess('shipments.write', ops, [], SCOPE)).toMatchObject({
      answer: 'allowed',
      rule: 'shipments.*',
      held: false,
    });
    expect(decideAccess('refunds.write', finance, [], SCOPE)).toMatchObject({
      answer: 'roleOnly',
      rule: null,
      held: true,
    });
    expect(decideAccess('refunds.write', ops, [], SCOPE).answer).toBe('notAllowed');
  });

  it('lets a deny rule win, only at its own level', () => {
    expect(decideAccess('shipments.read', finance, [{ capability_key: 'shipments.*' }], SCOPE)).toMatchObject(
      { answer: 'notAllowed', blocked: true },
    );
    const otherScope = [{ capability_key: 'shipments.*', scope_type: 'tenant', scope_id: 'org_other' }];
    expect(decideAccess('shipments.read', finance, otherScope, SCOPE).answer).toBe('allowed');
  });

  it('never says a plain yes when a deny rule refuses it at a narrower level', () => {
    const denies = [{ capability_key: 'shipments.read', scope_type: 'client', scope_id: 'cl_example' }];
    expect(decideAccess('shipments.read', finance, denies, SCOPE)).toMatchObject({
      answer: 'partly',
      blockedBelow: ['client'],
    });
    const tenantDeny = [{ capability_key: 'shipments.read', scope_type: 'tenant' }];
    expect(decideAccess('shipments.read', finance, tenantDeny, { type: 'platform', id: null }).answer).toBe(
      'partly',
    );
  });

  it('reads a rule exactly as stored, like the server', () => {
    const spaced = buildMatrixRoles([], [], [{ key: 'typo', capability_keys: ['shipments.read '] }])[0]!;
    expect(decideAccess('shipments.read', spaced, [], SCOPE).answer).toBe('notAllowed');
  });

  it('leaves out inactive roles, keeps policy-only roles, and lists no wildcard as a permission', () => {
    const withPolicyRole = buildMatrixRoles(ROLES, PERMISSIONS, [
      ...POLICY.roles,
      { key: 'super_admin', capability_keys: ['*'] },
    ]);
    expect(withPolicyRole.map((role) => role.key)).toEqual(['ops_admin', 'finance', 'super_admin']);
    expect(matrixPermissions(['shipments.read', '*'], withPolicyRole)).toEqual([
      'refunds.write',
      'shipments.read',
    ]);
  });
});

describe('Access control table', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.pushState(null, '', '/platform/access');
  });

  it('shows every role against every permission and narrows by search and role', async () => {
    mockReads();
    const user = userEvent.setup();
    renderAccess();
    expect(await screen.findByTestId('access-matrix-shipments.write-ops_admin')).toHaveAttribute(
      'data-answer',
      'allowed',
    );
    expect(screen.getByTestId('access-matrix-refunds.write-finance')).toHaveAttribute(
      'data-answer',
      'roleOnly',
    );
    expect(screen.getByTestId('access-matrix-shipments.write-finance')).toHaveAttribute(
      'data-answer',
      'notAllowed',
    );
    expect(screen.queryByText('Old role')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Finance: On the role only\. Why\?/ })).toBeInTheDocument();

    await user.type(screen.getByTestId('access-matrix-search'), 'refunds');
    expect(screen.queryByTestId('access-matrix-row-shipments.read')).not.toBeInTheDocument();
    await user.selectOptions(screen.getByTestId('access-matrix-role'), 'finance');
    expect(screen.getAllByRole('columnheader')).toHaveLength(2);
  });

  it('answers why: the rule, the grant, the ladder, the people, and one person checked by the server', async () => {
    mockReads();
    const check = vi.spyOn(api, 'user_capability_eval_v1').mockResolvedValue({
      allowed: false,
      reason: 'missing_capability',
      capability_key: 'refunds.write',
      scope_type: 'tenant',
      scope_id: 'org_example',
      role_keys: ['finance'],
      granted_capabilities: [],
      policy_source: {},
    } as unknown as Awaited<ReturnType<typeof api.user_capability_eval_v1>>);
    const user = userEvent.setup();
    renderAccess();
    await user.click(await screen.findByTestId('access-matrix-refunds.write-finance'));
    const why = await screen.findByTestId('access-why');
    expect(why).toHaveTextContent(/the access policy does not allow it/);
    expect(why).toHaveTextContent(/Policy ruleNone/);
    expect(why).toHaveTextContent(/On the roleSince .*2026/);
    expect(why).not.toHaveTextContent(/2026-05-01T/);
    expect(within(why).getByTestId('access-why-ladder-step-tenant')).toHaveClass('is-match');
    expect(within(why).getByTestId('access-why-people')).toHaveTextContent(/^Huda Example$/);
    expect(check).not.toHaveBeenCalled();

    await user.selectOptions(within(why).getByLabelText('Check a person'), 'u1');
    expect(await within(why).findByText('denied')).toBeInTheDocument();
    expect(check).toHaveBeenCalledWith(
      expect.objectContaining({ capability_key: 'refunds.write', user_id: 'u1', scope_type: 'tenant' }),
    );

    expect(why).toHaveTextContent('1 request waiting');
    await user.click(within(why).getByRole('button', { name: 'Review' }));
    expect(await screen.findByTestId('access-requests-pane')).toBeInTheDocument();
  });

  it('starts an access request from the answer', async () => {
    mockReads();
    const user = userEvent.setup();
    renderAccess();
    await user.click(await screen.findByTestId('access-matrix-shipments.write-finance'));
    await user.click(
      within(await screen.findByTestId('access-why')).getByRole('button', { name: 'Request access' }),
    );
    expect(await screen.findByTestId('access-request-modal-body')).toBeInTheDocument();
  });

  it('says when a deny rule blocks the permission', async () => {
    mockReads([{ capability_key: 'shipments.read' }]);
    const user = userEvent.setup();
    renderAccess();
    await user.click(await screen.findByTestId('access-matrix-shipments.read-finance'));
    expect(await screen.findByTestId('access-why')).toHaveTextContent(/deny rule/);
  });

  it('tests deny rules at the level asked about, not the level the policy came from', async () => {
    mockReads([{ capability_key: 'shipments.read', scope_type: 'tenant', scope_id: 'org_example' }]);
    const resolved = queries.useResolveAccessPolicy('tenant', 'org_example');
    vi.mocked(queries.useResolveAccessPolicy).mockReturnValue({
      ...resolved,
      data: { ...resolved.data!, scope_type: 'global', scope_id: null },
    } as ReturnType<typeof queries.useResolveAccessPolicy>);
    renderWithProviders(<AccessModule />, {
      identity: {
        capabilities: ['access_policy.read'],
        user: { access_scope_type: 'tenant', organization_id: 'org_example' },
        scope: { tenant: { id: 'org_example', label: 'Example Delivery', rank: 2 } },
      },
    });
    expect(await screen.findByTestId('access-matrix-shipments.read-finance')).toHaveAttribute(
      'data-answer',
      'notAllowed',
    );
  });

  it('reads in Arabic', async () => {
    mockReads();
    const user = userEvent.setup();
    renderAccess('ar');
    expect(await screen.findByTestId('access-matrix-legend')).toHaveTextContent(
      ar.platformAccess.matrix.allowed,
    );
    expect(findUntranslated(screen.getByTestId('access-matrix-legend'))).toEqual([]);
    expect(findUntranslated(screen.getByTestId('access-tabs'))).toEqual([]);
    await user.click(screen.getByTestId('access-matrix-refunds.write-finance'));
    // The only Latin text left is the person's own address in the picker.
    expect(findUntranslated(await screen.findByTestId('access-why'))).toEqual(['text: huda@example.com']);
  });
});
