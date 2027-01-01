import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../api';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('../supabase', () => ({
  getSupabaseClient: () => ({ schema: () => ({ rpc }), rpc }),
}));

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [org, node, sibling, user, role, assignment, decision, correlation] = Array.from(
  { length: 8 },
  (_, index) => uuid(index + 1),
);
const byId = { organization_id: org, user_id: user, role_id: role };
const byKey = { organization_id: org, target_user_id: user, role_key: 'finance' };

function backend(
  name: string,
  scope: string | null,
  mismatch: {
    result?: Record<string, unknown>;
    row?: Record<string, unknown>;
    audit?: Record<string, unknown>;
  } = {},
) {
  const revoke = name.includes('revoke');
  const result = {
    ok: true,
    role_id: role,
    ...(name.startsWith('rbac_') ? { user_id: user } : { target_user_id: user, role_key: 'finance' }),
    scope_node_id: scope,
    rbac_user_role_assignment_id: assignment,
    settings_resolution_id: decision,
    correlation_id: correlation,
    action: revoke ? 'revoked' : 'granted',
    idempotent_no_op: false,
    effective_from: '2000-01-01T00:00:00Z',
    ...mismatch.result,
  };
  const rows: Record<string, unknown> = {
    users: { id: user, organization_id: org },
    user_directory: {
      id: user,
      organization_id: org,
      active_role_keys: ['finance'],
      active_role_assignments: revoke
        ? []
        : [{ id: assignment, role_key: 'finance', scope_node_id: scope, ...mismatch.row }],
    },
    rbac_user_role_assignments: {
      ...byId,
      id: assignment,
      role_key: 'finance',
      scope_node_id: scope,
      effective_from: result.effective_from,
      revoked_at: revoke ? '2026-12-01T12:00:00Z' : null,
      ...mismatch.row,
    },
    rbac_roles: { id: role, key: 'finance', is_active: true },
    rbac_role_summary: { id: role, key: 'finance', is_active: true },
  };
  rpc.mockImplementation(async (method: string, args) => {
    if (method === name) return { data: result };
    if (method === 'ui_get_resource_v1') return { data: rows[args.p_resource] };
    if (method === 'ui_list_user_security_actions_v1') {
      const audit = {
        id: decision,
        resource_type: 'rbac_user_role_assignment',
        resource_id: assignment,
        decision_point: name,
        decision_outcome: result.action,
        correlation_id: correlation,
        decision_inputs: {
          ...byKey,
          role_id: role,
          effective_from: result.effective_from,
          idempotent_no_op: result.idempotent_no_op,
          scope_node_id: scope,
          reason: 'rotation',
          ...mismatch.audit,
        },
      };
      return { data: { rows: [audit], total: 1 } };
    }
    throw new Error('Unexpected RPC ' + method);
  });
}

describe('exact role writes through the live API adapter', () => {
  beforeEach(() => {
    rpc.mockReset();
  });

  it.each([null, node])('preserves exact p_args through all four write RPCs for %s', async (scope) => {
    const common = { scope_node_id: scope, reason: 'rotation' };
    const revoke = { ...common, assignment_id: assignment };
    for (const [name, args] of [
      ['grant_user_role_v1', { ...byKey, ...common }],
      ['revoke_user_role_v1', { ...byKey, ...revoke }],
      ['rbac_grant_role_v1', { ...byId, ...common }],
      ['rbac_revoke_role_v1', { ...byId, ...revoke }],
    ] as const) {
      backend(name, scope);
      const result = await api[name](args as never);
      expect(result.rbac_user_role_assignment_id).toBe(assignment);
      expect(rpc).toHaveBeenCalledWith(name, { p_args: args, ...(scope && { p_scope_node_id: scope }) });
      const byKey = name.includes('user_role');
      expect(rpc).toHaveBeenCalledWith('ui_get_resource_v1', {
        p_resource: byKey ? 'user_directory' : 'rbac_user_role_assignments',
        p_id: byKey ? user : assignment,
      });
    }
  });

  it('binds assignment-only revoke replays and rejects missing assignment evidence', async () => {
    const args = { organization_id: org, scope_node_id: node, assignment_id: assignment };
    const result = { action: 'noop', idempotent_no_op: true };
    backend('rbac_revoke_role_v1', node, { result });
    await expect(api.rbac_revoke_role_v1(args)).resolves.toMatchObject(result);
    expect(rpc).toHaveBeenCalledWith('rbac_revoke_role_v1', { p_args: args, p_scope_node_id: node });
    backend('rbac_revoke_role_v1', node, { result: { ...result, rbac_user_role_assignment_id: null } });
    await expect(api.rbac_revoke_role_v1(args)).rejects.toThrow();
  });

  it.each(['PGRST202', 'sibling conflict'])(
    'never falls back to an unscoped write on %s',
    async (message) => {
      const args = { ...byKey, scope_node_id: node };
      rpc.mockResolvedValueOnce({ error: { message } });
      await expect(api.grant_user_role_v1(args)).rejects.toThrow(message);
      expect(rpc.mock.calls).toEqual([['grant_user_role_v1', { p_args: args, p_scope_node_id: node }]]);
    },
  );

  it.each([
    { result: { scope_node_id: null } },
    { result: { assignment_id: sibling } },
    { result: { settings_resolution_id: null } },
    { result: { idempotent_no_op: true } },
    { result: { effective_from: '2099-01-01T00:00:00Z' } },
    { audit: { idempotent_no_op: true } },
    { row: { scope_node_id: sibling } },
    { row: { id: sibling } },
    { result: { target_user_id: sibling } },
    { result: { effective_to: '2000-01-01T00:00:00Z' } },
    { audit: { scope_node_id: sibling } },
  ])('refuses mismatched grant evidence %j', async (mismatch) => {
    backend('grant_user_role_v1', node, mismatch);
    await expect(api.grant_user_role_v1({ ...byKey, scope_node_id: node })).rejects.toThrow();
  });

  it('keeps the requested expiry and rejects unscoped or zone-less windows', async () => {
    const effective_to = '2099-06-01T00:00:00Z';
    const args = { ...byId, scope_node_id: node, effective_to };
    backend('rbac_grant_role_v1', node, { result: { effective_to }, row: { effective_to } });
    await expect(api.rbac_grant_role_v1({ ...args, scope_node_id: null })).rejects.toThrow();
    await expect(
      api.rbac_grant_role_v1({ ...args, effective_to: effective_to.slice(0, -1) }),
    ).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
    await api.rbac_grant_role_v1(args);
    expect(rpc).toHaveBeenCalledWith('rbac_grant_role_v1', { p_args: args, p_scope_node_id: node });
  });

  it.each(['', ' ', 'invalid', 7, {}, undefined])(
    'refuses malformed node %j before dispatch',
    async (value) => {
      await expect(api.grant_user_role_v1({ ...byKey, scope_node_id: value as string })).rejects.toThrow();
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it('rejects contradictory user and scope claims before dispatch', async () => {
    await expect(
      api.rbac_grant_role_v1({ ...byId, target_user_id: sibling, scope_node_id: node }),
    ).rejects.toThrow();
    await expect(
      api.revoke_user_role_v1({ ...byKey, scope_node_id: node, node_id: sibling }),
    ).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([{ id: uuid(10) }, { scope_node_id: sibling }, { role_id: uuid(11) }])(
    'rejects an unrelated revoked assignment %j',
    async (row) => {
      backend('rbac_revoke_role_v1', null, { row });
      await expect(api.rbac_revoke_role_v1({ ...byId, assignment_id: assignment })).rejects.toThrow();
    },
  );

  it('rejects a return value pointing at another assignment even if that row matches', async () => {
    backend('rbac_revoke_role_v1', null);
    await expect(api.rbac_revoke_role_v1({ ...byId, assignment_id: uuid(12) })).rejects.toThrow();
  });
});
