import { beforeEach, expect, it, vi } from 'vitest';
import * as api from '../api';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('../supabase', () => ({ getSupabaseClient: () => ({ schema: () => ({ rpc }), rpc }) }));

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const [org, node, sibling, user, role, assignment, decision, correlation] = Array.from(
  { length: 8 },
  (_, index) => uuid(index + 1),
);
const byId = { organization_id: org, user_id: user, role_id: role };
const byKey = { organization_id: org, target_user_id: user, role_key: 'finance' };

const absent = { action: 'noop', idempotent_no_op: true, rbac_user_role_assignment_id: null };
type Row = Record<string, unknown>;
type Evidence = { result?: Row; row?: Row; audit?: Row; items?: Row[]; directory?: Row; page?: Row };

function backend(name: string, scope_node_id: string | null, proof: Evidence = {}) {
  const revoke = name.includes('revoke');
  const id = proof.result?.rbac_user_role_assignment_id === null ? null : assignment;
  const target = name.startsWith('rbac_') ? { user_id: user } : { target_user_id: user, role_key: 'finance' };
  const window = id ? { effective_from: '2000-01-01T00:00:00Z' } : {};
  const roleId = proof.audit?.noop_reason ? {} : { role_id: role };
  const inputs = { ...target, scope_node_id, ...roleId, idempotent_no_op: !id, ...window };
  const result = {
    ...inputs,
    ok: true,
    rbac_user_role_assignment_id: id,
    settings_resolution_id: decision,
    correlation_id: correlation,
    action: id === null ? 'noop' : revoke ? 'revoked' : 'granted',
    ...proof.result,
  };
  const person = { id: user, organization_id: org };
  const revoked_at = revoke ? '2026-12-01T12:00:00Z' : null;
  const row = { ...byId, id: assignment, role_key: 'finance', scope_node_id, revoked_at, ...proof.row };
  const roleRow = { id: role, key: 'finance', is_active: true, organization_id: org };
  const rows: Record<string, unknown> = {
    users: person,
    user_directory: { ...person, active_role_assignments: revoke ? [] : [row], ...proof.directory },
    rbac_user_role_assignments: { ...window, ...row },
    rbac_roles: roleRow,
    rbac_role_summary: roleRow,
  };
  rpc.mockImplementation(async (method: string, args) => {
    if (method === name) return { data: result };
    if (method === 'ui_get_resource_v1') return { data: rows[args.p_resource] };
    if (method === 'ui_list_resource_v1') {
      const items = proof.items ?? [];
      return { data: { items, total: items.length, has_more: false, offset: 0, ...proof.page } };
    }
    if (method === 'ui_list_user_security_actions_v1') {
      const audit = {
        id: decision,
        organization_id: org,
        resource_type: id ? 'rbac_user_role_assignment' : 'user',
        resource_id: id ?? user,
        decision_point: name,
        decision_outcome: result.action,
        correlation_id: correlation,
        decision_inputs: { ...inputs, reason: 'rotation', ...proof.audit },
      };
      return { data: { rows: [audit], total: 1 } };
    }
    throw new Error('Unexpected RPC ' + method);
  });
}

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
    const keyed = name.includes('user_role');
    expect(rpc).toHaveBeenCalledWith('ui_get_resource_v1', {
      p_resource: keyed ? 'user_directory' : 'rbac_user_role_assignments',
      p_id: keyed ? user : assignment,
    });
  }
});

it.each([null, node])('proves absence on both tuple revokes at %s', async (scope_node_id) => {
  backend('revoke_user_role_v1', scope_node_id, { result: absent });
  await expect(api.revoke_user_role_v1({ ...byKey, scope_node_id })).resolves.toMatchObject(absent);
  const query = { p_target_user_id: user, p_limit: 5 };
  expect(rpc).toHaveBeenCalledWith('ui_list_user_security_actions_v1', query);
  const history = { ...byId, id: assignment, scope_node_id, revoked_at: '2026-12-01T12:00:00Z' };
  backend('rbac_revoke_role_v1', scope_node_id, { result: absent, items: scope_node_id ? [history] : [] });
  await expect(api.rbac_revoke_role_v1({ ...byId, scope_node_id })).resolves.toMatchObject(absent);
  expect(rpc).toHaveBeenCalledWith('ui_list_resource_v1', expect.objectContaining({ p_filters: byId }));
});

it('requires the audited reason for an unknown role key', async () => {
  const audit = { noop_reason: 'role_key_not_found' };
  backend('revoke_user_role_v1', null, { result: absent, audit });
  await expect(api.revoke_user_role_v1(byKey)).resolves.toMatchObject(absent);
});

it.each([
  { result: { action: 'revoked' } },
  { result: { idempotent_no_op: false } },
  { result: { user_id: sibling } },
  { result: { role_id: sibling } },
  { result: { scope_node_id: undefined } },
  { result: { assignment_id: assignment } },
  { result: { correlation_id: null } },
  { result: { ok: false } },
  { page: { items: null } },
  { page: { total: 1 } },
  { items: [{ ...byId, id: assignment, scope_node_id: sibling, revoked_at: null }] },
])('rejects conflicting tuple evidence %j', async (proof: Evidence) => {
  backend('rbac_revoke_role_v1', null, { ...proof, result: { ...absent, ...proof.result } });
  await expect(api.rbac_revoke_role_v1(byId)).rejects.toThrow();
});

it.each([
  { audit: { scope_node_id: sibling } },
  { audit: { role_id: sibling } },
  { directory: { active_role_assignments: undefined } },
  {
    directory: { active_role_assignments: [{ id: assignment, role_key: 'finance', scope_node_id: null }] },
  },
])('requires user audit and exact absence %j', async (proof: Evidence) => {
  backend('revoke_user_role_v1', null, { result: absent, ...proof });
  await expect(api.revoke_user_role_v1(byKey)).rejects.toThrow();
});

it('never accepts a missing assignment on a grant or explicit revoke', async () => {
  backend('grant_user_role_v1', null, { result: absent });
  await expect(api.grant_user_role_v1(byKey)).rejects.toThrow();
  backend('revoke_user_role_v1', null, { result: absent });
  await expect(api.revoke_user_role_v1({ ...byKey, assignment_id: assignment })).rejects.toThrow();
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

it.each(['PGRST202', 'sibling conflict'])('never widens on %s', async (message) => {
  const args = { ...byKey, scope_node_id: node };
  rpc.mockResolvedValueOnce({ error: { message } });
  await expect(api.grant_user_role_v1(args)).rejects.toThrow(message);
  expect(rpc.mock.calls).toEqual([['grant_user_role_v1', { p_args: args, p_scope_node_id: node }]]);
});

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
  backend('rbac_grant_role_v1', node, { row: { effective_from: null } });
  await expect(api.rbac_grant_role_v1({ ...byId, scope_node_id: node })).rejects.toThrow();
  expect(rpc).toHaveBeenCalledWith('rbac_grant_role_v1', { p_args: args, p_scope_node_id: node });
});

it.each(['', ' ', 'invalid', 7, {}, undefined])('rejects node %j', async (value) => {
  await expect(api.grant_user_role_v1({ ...byKey, scope_node_id: value as string })).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalled();
});

it('rejects contradictory user and scope claims before dispatch', async () => {
  const conflict = { ...byId, target_user_id: sibling, scope_node_id: node };
  await expect(api.rbac_grant_role_v1(conflict)).rejects.toThrow();
  await expect(
    api.revoke_user_role_v1({ ...byKey, scope_node_id: node, node_id: sibling }),
  ).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalled();
});

it.each([
  { row: { id: sibling } },
  { row: { scope_node_id: sibling } },
  { row: { role_id: sibling } },
  { result: { effective_from: undefined } },
  { row: { effective_from: '2001-01-01T00:00:00Z' } },
  { row: { effective_to: '2099-01-01T00:00:00Z' } },
  { result: { rbac_user_role_assignment_id: sibling }, row: { id: sibling } },
])('rejects unrelated revocation %j', async (proof) => {
  backend('rbac_revoke_role_v1', null, proof);
  await expect(api.rbac_revoke_role_v1({ ...byId, assignment_id: assignment })).rejects.toThrow();
});
