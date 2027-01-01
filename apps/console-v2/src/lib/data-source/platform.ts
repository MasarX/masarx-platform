import {
  assertLiveUserScopeReadback,
  assertReadbackValue,
  buildEnvelope,
  buildTenantSignupReviewSeedResult,
  compactRecord,
  type DataSourceForcePasswordResetArgs,
  type DataSourceGrantUserRoleArgs,
  type DataSourceOrganizationProfile,
  type DataSourceOrganizationProfileUpdateArgs,
  type DataSourceReactivateUserArgs,
  type DataSourceRevokeSessionArgs,
  type DataSourceRevokeUserRoleArgs,
  type DataSourceSuspendUserArgs,
  type DataSourceTenantSignupConsoleRequestArgs,
  type DataSourceTenantUserInviteArgs,
  getLookups,
  hasCapability,
  type ListResult,
  liveBackendUnavailableError,
  livePArgsMutationResult,
  liveRpc,
  liveRpcTarget,
  nextResourceId,
  normalizeLiveListResult,
  objectRecord,
  phaseC6Rpc,
  type RbacRoleMutationResult,
  type RbacGrantArgs,
  type RbacRevokeArgs,
  type RbacTemplateProvisionMutationResult,
  type RbacTemplateProvisionRoleResult,
  type RbacUserRoleAssignmentMutationResult,
  readFunctionErrorMessage,
  readLiveResourceListReadback,
  requireFunctionMutationResult,
  requireLiveDomainEvidence,
  requireLiveEvidence,
  requireLiveMutationResult,
  requireLiveResourceListReadback,
  requireLiveResourceReadback,
  requireLiveStringField,
  RESOURCE_DATA,
  seed,
  delay,
  sleep,
  state,
  TENANT_SIGNUP_REVIEW_READBACK_ATTEMPTS,
  TENANT_SIGNUP_REVIEW_READBACK_DELAY_MS,
  type UserDeviceRevokeResult,
  type UserSecurityActionRow,
  type UserSessionRow,
  withRequiredLiveStringField,
} from '../data-source';
import { inRoleWindow, isRoleUuid, validRoleAssignments } from '../role-scope';
import { hostedInviteRedirect } from '../hosted-redirect';
import { SEED_MODE_ENABLED } from '../seed-loader';
import { getSupabaseClient } from '../supabase';
import { normalizeSafeExternalResourceUrl } from '../safe-url';
import { asNonEmptyString, type ResourceRow } from './shared';
import type { UiOnboardingReadiness } from '../../types/domain';

export async function rbac_create_role_v1(
  args: Record<string, unknown>,
): Promise<RbacRoleMutationResult> {
  const live = await livePArgsMutationResult('rbac_create_role_v1', args, ['rbac_role_id', 'role_id', 'id']);
  if (live) {
    const result = withRequiredLiveStringField<RbacRoleMutationResult>(
      live,
      ['rbac_role_id', 'role_id', 'id'],
      'rbac_role_id',
      'rbac_create_role_v1 did not return rbac_role_id',
    );
    const idempotent = live.idempotent_no_op === true || asNonEmptyString(live.action) === 'noop';
    await requireLiveRbacRoleReadback('rbac_create_role_v1', result.rbac_role_id, {
      args,
      assertMutableFields: !idempotent,
    });
    return result;
  }
  await sleep(60);
  return buildEnvelope({
    rbac_role_id: (args.role_id as string | undefined) ?? nextResourceId('rbac_role'),
    action: 'created',
    idempotent_no_op: false,
  }) as RbacRoleMutationResult;
}

export async function rbac_update_role_v1(
  args: Record<string, unknown>,
): Promise<RbacRoleMutationResult> {
  const live = await livePArgsMutationResult('rbac_update_role_v1', args, ['rbac_role_id', 'role_id', 'id']);
  if (live) {
    const result = withRequiredLiveStringField<RbacRoleMutationResult>(
      live,
      ['rbac_role_id', 'role_id', 'id'],
      'rbac_role_id',
      'rbac_update_role_v1 did not return rbac_role_id',
    );
    await requireLiveRbacRoleReadback('rbac_update_role_v1', result.rbac_role_id, {
      args,
      assertMutableFields: true,
    });
    return result;
  }
  await sleep(60);
  return buildEnvelope({
    rbac_role_id: (args.role_id as string | undefined) ?? nextResourceId('rbac_role'),
    action: 'updated',
  }) as RbacRoleMutationResult;
}

export async function rbac_delete_role_v1(
  args: Record<string, unknown>,
): Promise<RbacRoleMutationResult> {
  const live = await livePArgsMutationResult('rbac_delete_role_v1', args, ['rbac_role_id', 'role_id', 'id']);
  if (live) {
    const result = withRequiredLiveStringField<RbacRoleMutationResult>(
      live,
      ['rbac_role_id', 'role_id', 'id'],
      'rbac_role_id',
      'rbac_delete_role_v1 did not return rbac_role_id',
    );
    await requireLiveRbacRoleReadback('rbac_delete_role_v1', result.rbac_role_id, {
      args,
      requireInactive: true,
      requireAssignmentsRevoked: Number(live.assignments_revoked ?? 0) > 0,
    });
    return result;
  }
  await sleep(60);
  return buildEnvelope({
    rbac_role_id: (args.role_id as string | undefined) ?? nextResourceId('rbac_role'),
    action: 'deleted',
    idempotent_no_op: false,
    assignments_revoked: 0,
  }) as RbacRoleMutationResult;
}

type RoleWrite = DataSourceGrantUserRoleArgs | DataSourceRevokeUserRoleArgs | RbacGrantArgs | RbacRevokeArgs;
type RoleRpc = 'grant_user_role_v1' | 'revoke_user_role_v1' | 'rbac_grant_role_v1' | 'rbac_revoke_role_v1';

async function writeRole(rpcName: RoleRpc, args: RoleWrite) {
  const byKey = !rpcName.startsWith('rbac_');
  const revoke = rpcName.includes('revoke');
  const fields = new Set([
    'organization_id', 'scope_node_id', 'reason', 'target_user_id',
    ...(byKey ? ['role_key'] : ['role_id', 'user_id']),
    ...(revoke ? ['assignment_id'] : ['effective_to']),
  ]);
  if (Object.keys(args).some((key) => !fields.has(key)) ||
    (args.user_id !== undefined && args.target_user_id !== undefined && args.user_id !== args.target_user_id)) {
    throw new Error(rpcName + ' conflicting or unsupported role arguments');
  }
  const scope = args.scope_node_id ?? null;
  if (('scope_node_id' in args && args.scope_node_id === undefined) ||
      (scope !== null && (!isRoleUuid(scope) || !isRoleUuid(args.organization_id)))) {
    throw new Error(rpcName + ' invalid role scope');
  }
  const userId = asNonEmptyString(args.target_user_id ?? args.user_id);
  const roleId = asNonEmptyString(args.role_id);
  const roleKey = asNonEmptyString(args.role_key);
  const requestedId = asNonEmptyString(args.assignment_id);
  if ((byKey && (!userId || !roleKey)) || (!byKey && !requestedId && (!roleId || !userId)) ||
      (scope && [args.assignment_id, args.target_user_id, args.user_id, args.role_id]
        .some((id) => id !== undefined && !isRoleUuid(id))) ||
      ('assignment_id' in args && !requestedId)) throw new Error(rpcName + ' invalid role target');
  if ('effective_to' in args && (!scope || typeof args.effective_to !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/i.test(args.effective_to) || !(Date.parse(args.effective_to) > Date.now()))) {
    throw new Error(rpcName + ' invalid grant expiry');
  }
  const ids = ['rbac_user_role_assignment_id', 'user_role_assignment_id', 'assignment_id', 'id'];
  const wire: Record<string, unknown> = { ...args };
  if (!byKey && args.target_user_id !== undefined) {
    wire.user_id = userId;
    delete wire.target_user_id;
  }
  // PostgREST must select the two-argument overload for a node. A legacy
  // jsonb function could silently ignore a selector supplied only inside p_args.
  const response = await liveRpc(rpcName, { p_args: wire, ...(scope && { p_scope_node_id: scope }) });
  const live = response && requireLiveMutationResult(response.data, rpcName, ids);
  if (!live) {
    if (scope) throw liveBackendUnavailableError(rpcName);
    await sleep(60);
    return buildEnvelope({
      rbac_user_role_assignment_id: requestedId ?? nextResourceId('rbac_user_role_assignment'),
      action: revoke ? 'revoked' : 'granted',
      idempotent_no_op: false,
    }) as RbacUserRoleAssignmentMutationResult;
  }
  const absent = live.rbac_user_role_assignment_id === null;
  if (absent && (!revoke || requestedId || live.action !== 'noop' || live.scope_node_id !== scope ||
    (!byKey && 'role_key' in live) || live.effective_from != null || live.effective_to != null)) throw new Error(rpcName + ' invalid absent assignment');
  const assignmentId = absent ? null : requireLiveStringField(live, ids, rpcName + ' did not return role assignment evidence');
  const result = { ...live, rbac_user_role_assignment_id: assignmentId } as RbacUserRoleAssignmentMutationResult;
  for (const key of ids) {
    if (key in live) assertReadbackValue(live[key], requestedId ?? assignmentId, key, rpcName);
  }
  assertReadbackValue(live.scope_node_id ?? null, scope, 'scope_node_id', rpcName);
  for (const [key, expected] of Object.entries({
    organization_id: args.organization_id, target_user_id: userId, user_id: userId, role_key: roleKey, role_id: roleId,
  })) {
    if (expected && key in live) assertReadbackValue(live[key], expected, key, rpcName);
  }
  if (scope && !revoke && (live.effective_from == null || !inRoleWindow(live))) {
    throw new Error(rpcName + ' invalid grant window');
  }
  if ((scope || absent) && (live.ok !== true || live.rbac_user_role_assignment_id !== assignmentId ||
      (!isRoleUuid(live.role_id) && !(absent && byKey && !('role_id' in live))) ||
      !isRoleUuid(byKey ? live.target_user_id : live.user_id) || (byKey && live.role_key !== roleKey) ||
      (live.action !== (revoke ? 'revoked' : 'granted') && live.action !== 'noop') ||
      live.idempotent_no_op !== (live.action === 'noop') ||
      (!absent && !isRoleUuid(assignmentId)) || !isRoleUuid(live.correlation_id) || !isRoleUuid(live.settings_resolution_id))) {
    throw new Error(rpcName + ' missing scoped role audit evidence');
  }
  if (args.effective_to && Date.parse(String(live.effective_to)) !== Date.parse(String(args.effective_to))) {
    throw new Error(rpcName + ' conflicting expiry evidence');
  }
  const lifecycle = byKey && userId ? await requireLiveUserLifecycleReadback(rpcName, userId) : null;
  const directory = lifecycle?.directory;
  // The Users reader does not require access_policy.read. Bind the exact directory
  // row to the decision below, without relying on the cross-scope role-key rollup.
  if (directory && (scope || absent || 'active_role_assignments' in directory)) {
    const rows = directory.active_role_assignments;
    if (!validRoleAssignments(rows) || directory.id !== userId || lifecycle?.user?.id !== userId ||
      lifecycle?.user?.organization_id !== directory.organization_id ||
      (args.organization_id && directory.organization_id !== args.organization_id)) {
      throw new Error(rpcName + ' invalid role directory readback');
    }
    const matches = rows.filter((row) => row.id === assignmentId || row.role_key === roleKey);
    if (revoke ? matches.length > 0 : matches.length !== 1 || matches[0].id !== assignmentId ||
      matches[0].role_key !== roleKey || matches[0].scope_node_id !== scope) {
      throw new Error(rpcName + ' conflicting role directory readback');
    }
  } else if (absent) {
    if (byKey || !userId || !roleId) throw new Error(rpcName + ' missing role directory');
    await requireAbsentRole(rpcName, userId, roleId, args.organization_id);
  } else await requireLiveRbacAssignmentReadback(rpcName, {
    assignmentId,
    targetUserId: userId ?? asNonEmptyString(live.target_user_id ?? live.user_id),
    roleId: roleId ?? asNonEmptyString(live.role_id),
    roleKey,
    expectedStatus: revoke ? 'revoked' : 'active',
    scopeNodeId: scope,
    receipt: live,
    organizationId: args.organization_id,
  });
  if (byKey && userId) {
    await requireLiveUserSecurityActionReadback(rpcName, userId, rpcName, result, args.reason, {
      roleKey, assignmentId, scopeNodeId: scope, organizationId: directory?.organization_id,
    });
  }
  return result;
}

// History includes revoked assignments. Verify every page for the exact tuple,
// including siblings, before accepting a receipt without an assignment ID.
async function requireAbsentRole(rpcName: string, user_id: string, role_id: string, organization_id?: string) {
  const { role } = await requireLiveRbacRoleReadback(rpcName, role_id, { args: { organization_id } });
  assertReadbackValue(role.id, role_id, 'role.id', rpcName);
  const seen = new Set<string>();
  for (;;) {
    const offset = seen.size;
    const page = (await liveRpc<ResourceRow>('ui_list_resource_v1', {
      p_resource: 'rbac_user_role_assignments', p_filters: compactRecord({ user_id, role_id, organization_id }),
      p_offset: offset, p_limit: 100, p_sort: null,
    }))?.data;
    if (!page || page.offset !== offset || !Array.isArray(page.items) ||
        page.items.some(row => row?.user_id !== user_id || row.role_id !== role_id ||
          row.organization_id !== role.organization_id || !isRoleUuid(row.id) || typeof row.revoked_at !== 'string' ||
          !Number.isFinite(Date.parse(row.revoked_at)))) throw new Error(rpcName + ' conflicting assignment history');
    for (const row of page.items) seen.add(row.id);
    if (seen.size !== offset + page.items.length) throw new Error(rpcName + ' repeated assignment history');
    if (page.has_more === false && page.total === seen.size) return;
    if (page.has_more !== true || !page.items.length) throw new Error(rpcName + ' incomplete assignment history');
  }
}

export async function rbac_grant_role_v1(
  args: RbacGrantArgs,
): Promise<RbacUserRoleAssignmentMutationResult> {
  return writeRole('rbac_grant_role_v1', args);
}

export async function rbac_revoke_role_v1(
  args: RbacRevokeArgs,
): Promise<RbacUserRoleAssignmentMutationResult> {
  return writeRole('rbac_revoke_role_v1', args);
}

async function requireLiveTenantSignupRequestReadback(
  rpcName: string,
  requestId: string,
): Promise<{ request: Record<string, unknown>; summary: Record<string, unknown> }> {
  const request = await requireLiveResourceReadback('tenant_signup_requests', requestId, rpcName);
  const summary = await requireLiveResourceReadback('tenant_signup_request_summary', requestId, rpcName);
  return { request, summary };
}

function tenantSignupReviewReadbackStates(
  request: Record<string, unknown>,
  summary: Record<string, unknown>,
): string[] {
  return [
    asNonEmptyString(request.review_decision),
    asNonEmptyString(request.status),
    asNonEmptyString(summary.review_decision),
    asNonEmptyString(summary.status),
  ].map((value) => value?.toLowerCase()).filter((value): value is string => Boolean(value));
}

async function requireLiveResourceReadbackEventually(
  resourceKey: string,
  id: string,
  rpcName: string,
): Promise<Record<string, unknown>> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= TENANT_SIGNUP_REVIEW_READBACK_ATTEMPTS; attempt += 1) {
    try {
      return await requireLiveResourceReadback(resourceKey, id, rpcName);
    } catch (err) {
      lastError = err;
      if (attempt < TENANT_SIGNUP_REVIEW_READBACK_ATTEMPTS) {
        await delay(TENANT_SIGNUP_REVIEW_READBACK_DELAY_MS);
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`${rpcName} backend readback missing ${resourceKey}:${id}`);
}

async function requireLiveTenantSignupReviewReadback(
  rpcName: string,
  requestId: string,
  decision: string,
  merged: Record<string, unknown>,
): Promise<{ request: Record<string, unknown>; summary: Record<string, unknown> }> {
  const expectedDecision = decision.toLowerCase();
  let latest: { request: Record<string, unknown>; summary: Record<string, unknown> } | null = null;
  let observedRequestState: string[] = [];
  for (let attempt = 1; attempt <= TENANT_SIGNUP_REVIEW_READBACK_ATTEMPTS; attempt += 1) {
    latest = await requireLiveTenantSignupRequestReadback(rpcName, requestId);
    observedRequestState = tenantSignupReviewReadbackStates(latest.request, latest.summary);
    if (observedRequestState.includes(expectedDecision)) break;
    if (attempt < TENANT_SIGNUP_REVIEW_READBACK_ATTEMPTS) {
      await delay(TENANT_SIGNUP_REVIEW_READBACK_DELAY_MS);
    }
  }
  if (!latest || !observedRequestState.includes(expectedDecision)) {
    const observed = observedRequestState.length ? observedRequestState.join(', ') : 'none';
    throw new Error(`${rpcName} backend readback did not reflect ${expectedDecision} decision (observed: ${observed})`);
  }
  const { request, summary } = latest;

  if (expectedDecision !== 'approved') return { request, summary };

  const organizationId =
    asNonEmptyString(merged.approved_organization_id) ??
    asNonEmptyString(merged.organization_id) ??
    asNonEmptyString(request.approved_organization_id) ??
    asNonEmptyString(summary.approved_organization_id);
  const userId =
    asNonEmptyString(merged.approved_user_id) ??
    asNonEmptyString(merged.user_id) ??
    asNonEmptyString(request.approved_user_id) ??
    asNonEmptyString(summary.approved_user_id);
  if (!organizationId) throw new Error(`${rpcName} approval readback missing approved organization`);
  if (!userId) throw new Error(`${rpcName} approval readback missing approved user`);

  await requireLiveResourceReadbackEventually('organizations', organizationId, rpcName);
  await requireLiveResourceReadbackEventually('users', userId, rpcName);
  await requireLiveResourceReadbackEventually('user_directory', userId, rpcName);
  return { request, summary };
}

export async function tenant_signup_review_apply_v1(
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const requestId =
    asNonEmptyString(args.request_id) ??
    asNonEmptyString(args.tenant_signup_request_id) ??
    asNonEmptyString(args.id);
  const decision = asNonEmptyString(args.decision)?.toLowerCase() ?? null;
  if (!requestId) throw new Error('tenant_signup_request_id is required');
  if (!decision) throw new Error('decision is required');

  const client = getSupabaseClient();
  if (client) {
    const metadata =
      args.metadata && typeof args.metadata === 'object' && !Array.isArray(args.metadata)
        ? (args.metadata as Record<string, unknown>)
        : args.decision_metadata && typeof args.decision_metadata === 'object' && !Array.isArray(args.decision_metadata)
          ? (args.decision_metadata as Record<string, unknown>)
          : undefined;
    const body: Record<string, unknown> = {
      request_id: requestId,
      decision,
    };
    const reason = asNonEmptyString(args.reason) ?? asNonEmptyString(args.decision_reason);
    if (reason) body.reason = reason;
    const inviteRedirectTo = asNonEmptyString(args.invite_redirect_to) ?? hostedInviteRedirect();
    if (inviteRedirectTo) body.invite_redirect_to = inviteRedirectTo;
    if (metadata) body.metadata = metadata;

    const invokeResult = await client.functions.invoke<Record<string, unknown>>(
      'tenant-signup-review',
      { body },
    );
    const { data, error } = invokeResult ?? {};
    if (error) {
      throw new Error(await readFunctionErrorMessage(error, 'tenant signup review failed'));
    }

    const { envelope, result, merged } = requireFunctionMutationResult(
      data,
      'tenant-signup-review',
      [
        'id',
        'status',
        'tenant_signup_request_id',
        'request_id',
        'reviewed_at',
        'organization_id',
        'approved_organization_id',
        'user_id',
        'approved_user_id',
        'invite_id',
        'invite_email_sent_at',
      ],
      { allowedBusinessStatuses: ['rejected'] },
    );
    const alreadyProcessed = Boolean(merged.already_processed ?? result.already_processed);
    const returnedRequestId =
      asNonEmptyString(merged.tenant_signup_request_id) ??
      asNonEmptyString(merged.request_id) ??
      asNonEmptyString(merged.id);
    if (!returnedRequestId) throw new Error('tenant-signup-review did not return request evidence');
    const returnedDecision =
      asNonEmptyString(alreadyProcessed ? result.review_decision : null) ??
      asNonEmptyString(alreadyProcessed ? result.status : null) ??
      asNonEmptyString(alreadyProcessed ? merged.review_decision : null) ??
      asNonEmptyString(alreadyProcessed ? merged.status : null) ??
      asNonEmptyString(merged.decision) ??
      asNonEmptyString(merged.review_decision) ??
      asNonEmptyString(merged.status);
    if (!returnedDecision) throw new Error('tenant-signup-review did not return decision status');
    const reviewReadback = await requireLiveTenantSignupReviewReadback(
      'tenant-signup-review',
      returnedRequestId,
      returnedDecision,
      merged,
    );
    const readback = { ...reviewReadback.request, ...reviewReadback.summary };
    if (returnedDecision.toLowerCase() === 'approved') {
      requireLiveEvidence(
        { ...merged, ...readback },
        [
          'organization_id',
          'approved_organization_id',
          'user_id',
          'approved_user_id',
          'approved_auth_user_id',
          'invite_id',
          'invite_email_sent_at',
        ],
        'tenant-signup-review approval did not return provisioning or invite evidence',
      );
    }
    const status =
      asNonEmptyString(readback.status) ??
      asNonEmptyString(merged.status) ??
      returnedDecision;
    const reviewDecision =
      asNonEmptyString(readback.review_decision) ??
      asNonEmptyString(merged.review_decision) ??
      returnedDecision;
    const approvedOrganizationId =
      asNonEmptyString(merged.approved_organization_id) ??
      asNonEmptyString(merged.organization_id) ??
      asNonEmptyString(merged.tenant_id) ??
      asNonEmptyString(readback.approved_organization_id) ??
      null;
    const approvedUserId =
      asNonEmptyString(merged.approved_user_id) ??
      asNonEmptyString(merged.user_id) ??
      asNonEmptyString(readback.approved_user_id) ??
      null;
    const approvedAuthUserId =
      asNonEmptyString(merged.approved_auth_user_id) ??
      asNonEmptyString(merged.invited_auth_user_id) ??
      asNonEmptyString(readback.approved_auth_user_id) ??
      null;
    const inviteEmailSentAt =
      asNonEmptyString(merged.invite_email_sent_at) ??
      asNonEmptyString(readback.invite_email_sent_at) ??
      null;
    const readbackInviteRedirectTo =
      asNonEmptyString(merged.invite_redirect_to) ??
      asNonEmptyString(readback.invite_redirect_to) ??
      null;
    return {
      ...readback,
      ...result,
      ...envelope,
      ok: true,
      tenant_signup_request_id: returnedRequestId,
      request_id: returnedRequestId,
      id: returnedRequestId,
      decision: reviewDecision,
      status,
      review_decision: reviewDecision,
      approved_organization_id: approvedOrganizationId,
      approved_user_id: approvedUserId,
      approved_auth_user_id: approvedAuthUserId,
      invite_email_sent_at: inviteEmailSentAt,
      invite_redirect_to: readbackInviteRedirectTo,
    };
  }

  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('tenant_signup_review_apply_v1');
  await sleep(60);
  return buildEnvelope(buildTenantSignupReviewSeedResult(requestId, decision));
}

export async function tenant_signup_console_request_v1(
  args: DataSourceTenantSignupConsoleRequestArgs,
): Promise<Record<string, unknown>> {
  const email = asNonEmptyString(args.email)?.toLowerCase();
  const fullName = asNonEmptyString(args.full_name);
  const organizationName = asNonEmptyString(args.organization_name);
  if (!email) throw new Error('email is required');
  if (!fullName) throw new Error('full_name is required');
  if (!organizationName) throw new Error('organization_name is required');

  const body = {
    ...args,
    email,
    full_name: fullName,
    organization_name: organizationName,
  };

  const client = getSupabaseClient();
  if (client) {
    const { data, error } = await client.functions.invoke<Record<string, unknown>>(
      'tenant-signup-console-request',
      { body },
    );
    if (error) {
      throw new Error(await readFunctionErrorMessage(error, 'tenant signup console request failed'));
    }
    const { envelope, result, merged } = requireFunctionMutationResult(
      data,
      'tenant-signup-console-request',
      ['tenant_signup_request_id', 'request_id', 'id', 'status'],
    );
    const requestId =
      asNonEmptyString(merged.tenant_signup_request_id) ??
      asNonEmptyString(merged.request_id) ??
      asNonEmptyString(merged.id);
    if (!requestId) throw new Error('tenant-signup-console-request did not return request id');
    const status = requireLiveStringField(
      merged,
      ['status'],
      'tenant-signup-console-request did not return status',
    );
    const requestReadback = await requireLiveTenantSignupRequestReadback(
      'tenant-signup-console-request',
      requestId,
    );
    const readback = { ...requestReadback.summary, ...requestReadback.request };
    const readbackStatus = asNonEmptyString(readback.status) ?? status;
    return {
      ...result,
      ...envelope,
      ...readback,
      ok: true,
      tenant_signup_request_id: requestId,
      request_id: requestId,
      id: requestId,
      status: readbackStatus,
    };
  }

  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('tenant_signup_console_request_v1');
  await sleep(60);
  const requests = (seed as { tenant_signup_requests?: Array<Record<string, unknown>> }).tenant_signup_requests ?? [];
  const requestId = `tsr_console_${Date.now()}`;
  const now = new Date().toISOString();
  const row = {
    id: requestId,
    email,
    full_name: fullName,
    organization_name: organizationName,
    organization_slug: asNonEmptyString(args.organization_slug) ?? null,
    website_url: asNonEmptyString(args.website_url) ?? null,
    phone: asNonEmptyString(args.phone) ?? null,
    notes: asNonEmptyString(args.notes) ?? null,
    locale: asNonEmptyString(args.locale) ?? 'en',
    status: 'pending',
    org_name: organizationName,
    industry: 'console',
    size: 'pending',
    received_at: now,
    created_at: now,
    updated_at: now,
    turnstile_verified: true,
    marketing: { source: 'console-v2' },
    metadata: { created_via: 'tenant-signup-console-request' },
  };
  requests.unshift(row);
  return buildEnvelope({
    id: requestId,
    tenant_signup_request_id: requestId,
    status: 'pending',
  });
}

/** Calls the `organization-profile` function; a failure throws with the function's error code. */
async function invokeOrganizationProfile(
  client: NonNullable<ReturnType<typeof getSupabaseClient>>,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { data, error } = await client.functions.invoke<Record<string, unknown>>('organization-profile', { body });
  if (error) throw new Error(await readFunctionErrorMessage(error, 'organization_profile_failed'));
  return objectRecord(data);
}

function organizationProfileFromReply(
  reply: Record<string, unknown>,
  organizationId: string,
): DataSourceOrganizationProfile {
  const profile = objectRecord(reply.profile);
  if (reply.ok !== true || asNonEmptyString(profile.id)?.toLowerCase() !== organizationId.toLowerCase()) {
    throw new Error('organization-profile backend readback missing profile');
  }
  const branding = objectRecord(objectRecord(profile.default_settings).branding);
  const logo = objectRecord(reply.logo);
  const artifactId = asNonEmptyString(logo.artifact_id);
  return {
    id: organizationId,
    name: asNonEmptyString(profile.name) ?? '',
    timezone: asNonEmptyString(profile.timezone) ?? '',
    locale: asNonEmptyString(profile.locale) ?? '',
    primary_color: asNonEmptyString(branding.primary_color) ?? '',
    secondary_color: asNonEmptyString(branding.secondary_color) ?? '',
    logo: artifactId
      ? {
          artifact_id: artifactId,
          file_name: asNonEmptyString(logo.file_name) ?? '',
          mime_type: asNonEmptyString(logo.mime_type) ?? '',
        }
      : null,
  };
}

// Logos chosen in seed mode, kept for this page load only.
const seedOrganizationLogos = new Map<string, { logo: DataSourceOrganizationProfile['logo']; url: string }>();

function seedOrganization(organizationId: string): Record<string, unknown> {
  if (!hasCapability('organizations.write')) throw new Error('organization_profile_forbidden');
  const target = (seed as { organizations?: Array<Record<string, unknown>> }).organizations
    ?.find((row) => row.id === organizationId);
  if (!target) throw new Error('organization_profile_forbidden');
  return target;
}

function seedOrganizationProfile(target: Record<string, unknown>): DataSourceOrganizationProfile {
  const id = String(target.id);
  return organizationProfileFromReply(
    { ok: true, profile: target, logo: seedOrganizationLogos.get(id)?.logo },
    id,
  );
}

export async function ui_read_organization_profile_v1(
  organizationId: string,
): Promise<DataSourceOrganizationProfile> {
  const client = getSupabaseClient();
  if (client) {
    return organizationProfileFromReply(
      await invokeOrganizationProfile(client, { action: 'read', organization_id: organizationId }),
      organizationId,
    );
  }
  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('ui_read_organization_profile_v1');
  await sleep(30);
  return seedOrganizationProfile(seedOrganization(organizationId));
}

/** A link to the saved logo that works for one minute. */
export async function ui_get_organization_logo_url_v1(organizationId: string): Promise<string> {
  const client = getSupabaseClient();
  if (client) {
    const reply = await invokeOrganizationProfile(client, { action: 'signed_url', organization_id: organizationId });
    const url = normalizeSafeExternalResourceUrl(asNonEmptyString(reply.signed_url));
    if (!url) throw new Error('logo_preview_failed');
    return url;
  }
  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('ui_get_organization_logo_url_v1');
  const url = seedOrganizationLogos.get(organizationId)?.url;
  if (!url) throw new Error('logo_not_found');
  return url;
}

export async function ui_update_organization_profile_v1(
  args: DataSourceOrganizationProfileUpdateArgs,
): Promise<DataSourceOrganizationProfile> {
  const { organization_id: organizationId, name, timezone, locale, primary_color, secondary_color, logo } = args;
  const fields = compactRecord({ name: name?.trim(), timezone, locale, primary_color, secondary_color });

  const client = getSupabaseClient();
  if (client) {
    const saved = organizationProfileFromReply(
      await invokeOrganizationProfile(client, {
        action: 'save',
        organization_id: organizationId,
        ...fields,
        ...logo,
      }),
      organizationId,
    );
    for (const [key, value] of Object.entries(fields)) {
      assertReadbackValue(saved[key as keyof typeof saved], value, key, 'organization-profile');
    }
    if (logo) {
      assertReadbackValue(saved.logo?.file_name, logo.file_name, 'logo.file_name', 'organization-profile');
      assertReadbackValue(saved.logo?.mime_type, logo.content_type, 'logo.mime_type', 'organization-profile');
    }
    return saved;
  }

  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('ui_update_organization_profile_v1');
  await sleep(60);
  const target = seedOrganization(organizationId);
  const settings = objectRecord(target.default_settings);
  Object.assign(target, compactRecord({ name: name?.trim(), timezone, locale }), {
    default_settings: {
      ...settings,
      branding: { ...objectRecord(settings.branding), ...compactRecord({ primary_color, secondary_color }) },
    },
  });
  if (logo) {
    seedOrganizationLogos.set(organizationId, {
      logo: {
        artifact_id: `${organizationId}-logo-${Date.now()}`,
        file_name: logo.file_name,
        mime_type: logo.content_type,
      },
      url: `data:${logo.content_type};base64,${logo.file_base64}`,
    });
  }
  return seedOrganizationProfile(target);
}

export async function ui_list_tenant_invitable_roles_v1(
  args: { organization_id?: string | null } = {},
): Promise<ListResult<ResourceRow>> {
  const organizationId =
    asNonEmptyString(args.organization_id) ??
    asNonEmptyString(state.user.organization_id) ??
    asNonEmptyString((state.scope?.tenant as Record<string, unknown> | undefined)?.id);
  if (!organizationId) throw new Error('organization_id is required');

  const live = await liveRpc('ui_list_tenant_invitable_roles_v1', {
    p_organization_id: organizationId,
  });
  if (live) return normalizeLiveListResult<ResourceRow>(live.data, 0, 200);

  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('RPC ui_list_tenant_invitable_roles_v1');
  await sleep(30);
  if (!hasCapability('users.manage')) {
    const err = new Error('Capability denied: users.manage') as Error & {
      code?: string;
      capability?: string;
    };
    err.code = 'capability_denied';
    err.capability = 'users.manage';
    throw err;
  }
  const rows = (RESOURCE_DATA().rbac_role_summary ?? [])
    .filter((row) => {
      const rec = row as Record<string, unknown>;
      return rec.organization_id === organizationId && rec.is_active !== false;
    })
    .map((row) => {
      const rec = row as Record<string, unknown>;
      return {
        id: rec.id,
        role_id: rec.id,
        organization_id: rec.organization_id,
        role_key: rec.key ?? rec.role_key,
        key: rec.key ?? rec.role_key,
        name: rec.name ?? rec.key ?? rec.role_key,
        description: rec.description ?? null,
        is_active: rec.is_active !== false,
      } as ResourceRow;
    })
    .sort((a, b) => String(a.role_key ?? a.key ?? '').localeCompare(String(b.role_key ?? b.key ?? '')));

  return {
    rows,
    total: rows.length,
    page: 0,
    page_size: rows.length || 200,
  };
}

export async function tenant_user_invite_v1(
  args: DataSourceTenantUserInviteArgs,
): Promise<Record<string, unknown>> {
  const email = asNonEmptyString(args.email)?.toLowerCase();
  const fullName = asNonEmptyString(args.full_name);
  const roleKey = asNonEmptyString(args.role_key)?.toLowerCase();
  if (!email) throw new Error('email is required');
  if (!fullName) throw new Error('full_name is required');
  if (!roleKey) throw new Error('role_key is required');

  const client = getSupabaseClient();
  if (client) {
    const shouldSendInviteEmail = args.send_invite_email !== false;
    const redirect = shouldSendInviteEmail
      ? asNonEmptyString(args.invite_redirect_to) ?? hostedInviteRedirect()
      : null;
    const body = {
      ...args,
      email,
      full_name: fullName,
      role_key: roleKey,
      send_invite_email: shouldSendInviteEmail,
      invite_redirect_to: redirect,
    };
    const { data, error } = await client.functions.invoke<Record<string, unknown>>(
      'tenant-user-invite',
      { body },
    );
    if (error) {
      throw new Error(await readFunctionErrorMessage(error, 'tenant user invite failed'));
    }
    const { envelope, result, merged } = requireFunctionMutationResult(
      data,
      'tenant-user-invite',
      ['user_id', 'auth_user_id', 'id', 'invite_id', 'invite_email_sent_at'],
    );
    const returnedUserId =
      asNonEmptyString(merged.user_id) ??
      asNonEmptyString(merged.auth_user_id) ??
      asNonEmptyString(merged.id);
    if (!returnedUserId) throw new Error('tenant-user-invite did not return user evidence');
    const assignmentId =
      asNonEmptyString(merged.rbac_user_role_assignment_id) ??
      asNonEmptyString(merged.user_role_assignment_id) ??
      asNonEmptyString(merged.assignment_id);
    const lifecycleReadback = await requireLiveUserLifecycleReadback('tenant-user-invite', returnedUserId);
    assertLiveUserScopeReadback(
      'tenant-user-invite',
      lifecycleReadback,
      asNonEmptyString(args.access_scope_type) ?? 'tenant',
      asNonEmptyString(args.access_scope_id),
    );
    await requireLiveUserRoleAssignmentReadback(
      'tenant-user-invite',
      returnedUserId,
      roleKey,
      assignmentId,
      lifecycleReadback.directory,
    );
    await requireLiveUserSecurityActionReadback(
      'tenant-user-invite',
      returnedUserId,
      'tenant_user_invite_apply_v1',
      merged,
      null,
      {
        roleKey,
        assignmentId,
        inviteEmail: email,
        inviteEmailSent: merged.invite_email_sent === true || merged.invite_email_sent === 'true',
        sendInviteEmailRequested: shouldSendInviteEmail,
        // The server chooses the link address from its own configuration and returns the one it used.
        inviteRedirectTo: asNonEmptyString(merged.invite_redirect_to) ?? redirect,
      },
    );
    return {
      ...result,
      ...envelope,
      ok: true,
      user_id: returnedUserId,
      email: asNonEmptyString(merged.email) ?? email,
      role_key: asNonEmptyString(merged.role_key) ?? roleKey,
    };
  }

  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('tenant_user_invite_v1');
  await sleep(60);
  const users = (seed as { users?: Array<Record<string, unknown>> }).users ?? [];
  const organizationId =
    asNonEmptyString(args.organization_id) ??
    asNonEmptyString(state.user.organization_id) ??
    asNonEmptyString((state.scope?.tenant as Record<string, unknown> | undefined)?.id);
  if (!organizationId) throw new Error('organization_id is required');
  const userId = `usr_invited_${email.replace(/[^a-z0-9]+/g, '_')}`;
  const accessScopeType = asNonEmptyString(args.access_scope_type) ?? 'tenant';
  const userTypeRows = getLookups('user_type');
  const requestedUserType = asNonEmptyString(args.user_type);
  const userType =
    requestedUserType ??
    (userTypeRows.some((row) => row.value === roleKey)
      ? roleKey
      : userTypeRows.find((row) => row.is_default)?.value ?? userTypeRows[0]?.value ?? 'ops_admin');
  const accessScopeId =
    accessScopeType === 'client' || accessScopeType === 'sender'
      ? asNonEmptyString(args.access_scope_id)
      : null;
  const existing = users.find((row) => String(row.email ?? '').toLowerCase() === email);
  if (existing) {
    existing.full_name = fullName;
    existing.user_type = userType;
    existing.status = existing.status === 'suspended' ? existing.status : 'invited';
    existing.access_scope_type = accessScopeType;
    existing.access_scope_id = accessScopeId;
  } else {
    users.push({
      id: userId,
      organization_id: organizationId,
      email,
      full_name: fullName,
      user_type: userType,
      access_scope_type: accessScopeType,
      access_scope_id: accessScopeId,
      status: 'invited',
      last_login_at: null,
      created_at: new Date().toISOString(),
    });
  }

  return buildEnvelope({
    user_id: existing?.id ?? userId,
    organization_id: organizationId,
    email,
    full_name: fullName,
    role_key: roleKey,
    status: 'invited',
    invite_email_sent: false,
  });
}

export async function public_tracking_review_request_v1(
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const target = liveRpcTarget();
  if (target) {
    const { data, error } = await target.rpc('public_tracking_review_request_v1', { p_input: args });
    if (error) throw new Error(error.message);
    return requireLiveMutationResult(data, 'public_tracking_review_request_v1', [
      'support_case_id',
      'outcome',
    ]);
  }
  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('RPC public_tracking_review_request_v1');
  await sleep(60);
  const decision = String(args.decision ?? '').toLowerCase();
  const outcome = decision.startsWith('reject') ? 'rejected' : 'applied';
  return buildEnvelope({
    support_case_id: args.support_case_id,
    outcome,
  });
}

export async function ui_execute_user_device_revoke_v1(
  deviceId: string,
  revokedReason: string,
): Promise<UserDeviceRevokeResult> {
  const id = asNonEmptyString(deviceId);
  const reason = asNonEmptyString(revokedReason);
  if (!id) throw new Error('ui_execute_user_device_revoke_v1 requires device_id');
  if (!reason) throw new Error('ui_execute_user_device_revoke_v1 requires revoked_reason');

  const live = await liveRpc<Record<string, unknown>>('ui_execute_user_device_revoke_v1', {
    p_action_key: 'user_devices.revoke',
    p_resource_key: 'user_devices',
    p_selection_ids: [id],
    p_selection_id: id,
    p_selection_count: 1,
    p_params: { revoked_reason: reason },
  });
  if (live) {
    const rec = requireLiveMutationResult(live.data, 'ui_execute_user_device_revoke_v1', [
      'device_id',
      'revoked_at',
      'items',
      'count',
    ]);
    const items = Array.isArray(rec.items) ? (rec.items as Array<Record<string, unknown>>) : [];
    const first = items[0] ?? {};
    const readback = await requireLiveUserDeviceRevokeReadback(
      'ui_execute_user_device_revoke_v1',
      id,
      reason,
    );
    const revokedAt = requireLiveStringField(
      {
        ...readback.device,
        ...readback.summary,
        ...rec,
        revoked_at:
          first.revoked_at ??
          rec.revoked_at ??
          readback.summary.revoked_at ??
          readback.device.revoked_at,
      },
      ['revoked_at'],
      'ui_execute_user_device_revoke_v1 did not return backend revocation evidence',
    );
    return {
      ok: true,
      status: String(rec.status ?? first.status ?? 'revoked'),
      device_id: String(first.id ?? rec.device_id ?? id),
      revoked_at: revokedAt,
      action_key: String(rec.action_key ?? 'user_devices.revoke'),
      resource_key: String(rec.resource_key ?? 'user_devices'),
      count: Number(rec.count ?? items.length ?? 1),
      items,
      ...rec,
    };
  }

  await sleep(80);
  const revokedAt = new Date().toISOString();
  return {
    ok: true,
    status: 'revoked',
    device_id: id,
    revoked_at: revokedAt,
    action_key: 'user_devices.revoke',
    resource_key: 'user_devices',
    count: 1,
    items: [{ id, status: 'revoked', revoked_at: revokedAt }],
  };
}

export async function ui_list_user_sessions_v1(
  targetUserId?: string | null,
  limit = 50,
): Promise<ListResult<UserSessionRow>> {
  const pageSize = Math.max(1, Math.min(limit, 100));
  const live = await liveRpc<Record<string, unknown>>('ui_list_user_sessions_v1', {
    p_target_user_id: targetUserId ?? null,
    p_limit: pageSize,
  });
  if (live) return normalizeLiveListResult<UserSessionRow>(live.data, 0, pageSize);

  const rows = ((seed as { user_sessions?: Array<UserSessionRow> }).user_sessions ?? [])
    .filter((row) => !targetUserId || row.user_id === targetUserId)
    .slice()
    .sort((a, b) => {
      const aTime = Date.parse(String(a.updated_at ?? a.last_seen_at ?? a.created_at ?? ''));
      const bTime = Date.parse(String(b.updated_at ?? b.last_seen_at ?? b.created_at ?? ''));
      return (Number.isNaN(bTime) ? 0 : bTime) - (Number.isNaN(aTime) ? 0 : aTime);
    })
    .slice(0, pageSize);
  return { rows, total: rows.length, page: 0, page_size: pageSize };
}

export async function ui_list_user_security_actions_v1(
  targetUserId: string,
  limit = 10,
): Promise<ListResult<UserSecurityActionRow>> {
  if (!targetUserId) {
    return { rows: [], total: 0, page: 0, page_size: limit };
  }
  const live = await liveRpc<Record<string, unknown>>('ui_list_user_security_actions_v1', {
    p_target_user_id: targetUserId,
    p_limit: limit,
  });
  if (live) return normalizeLiveListResult<UserSecurityActionRow>(live.data, 0, limit);

  const rows = ((seed.decision_log ?? []) as UserSecurityActionRow[])
    .filter((row) => row.resource_type === 'user' && String(row.resource_id ?? '') === targetUserId)
    .filter((row) =>
      [
        'grant_user_role_v1',
        'revoke_user_role_v1',
        'revoke_session_v1',
        'suspend_user_v1',
        'reactivate_user_v1',
        'force_password_reset_v1',
        'tenant_user_invite_apply_v1',
      ].includes(String(row.decision_point ?? '')),
    )
    .slice()
    .sort((a, b) => String(b.timestamp ?? '').localeCompare(String(a.timestamp ?? '')))
    .slice(0, limit);
  return { rows, total: rows.length, page: 0, page_size: limit };
}

async function requireLiveUserDeviceRevokeReadback(
  rpcName: string,
  deviceId: string,
  revokedReason?: string | null,
): Promise<{
  device: Record<string, unknown>;
  summary: Record<string, unknown>;
}> {
  const device = await requireLiveResourceReadback('user_devices', deviceId, rpcName);
  const summary = await requireLiveResourceReadback('user_device_summary', deviceId, rpcName);
  const readbacks = [device, summary];
  for (const row of readbacks) {
    const revokedAt = asNonEmptyString(row.revoked_at);
    const isRevoked = row.is_revoked === true || Boolean(revokedAt);
    if (!isRevoked) {
      throw new Error(`${rpcName} backend readback device ${deviceId} is not revoked`);
    }
  }
  const expectedReason = asNonEmptyString(revokedReason);
  if (expectedReason) {
    const readbackReason = asNonEmptyString(summary.revoked_reason) ?? asNonEmptyString(device.revoked_reason);
    if (readbackReason !== expectedReason) {
      throw new Error(`${rpcName} backend readback missing device revocation reason`);
    }
  }
  return { device, summary };
}

export async function requireLiveUserSecurityActionReadback(
  rpcName: string,
  targetUserId: string,
  decisionPoint: string,
  result: Record<string, unknown>,
  actionReason: string | null | undefined,
  expected?: {
    roleKey?: string | null;
    assignmentId?: string | null;
    scopeNodeId?: string | null;
    organizationId?: unknown;
    inviteEmail?: string | null;
    inviteEmailSent?: boolean | null;
    sendInviteEmailRequested?: boolean | null;
    inviteRedirectTo?: string | null;
  },
): Promise<Record<string, unknown>> {
  const expectedIntentId = asNonEmptyString(result.password_reset_intent_id);
  const expectedDecisionId = asNonEmptyString(result.settings_resolution_id);
  const expectedCorrelationId = asNonEmptyString(result.correlation_id);
  const expectedRoleKey = asNonEmptyString(expected?.roleKey);
  const expectedAssignmentId = asNonEmptyString(expected?.assignmentId);
  const expectedInviteEmail = asNonEmptyString(expected?.inviteEmail)?.toLowerCase();
  const expectedInviteEmailSent = expected?.inviteEmailSent;
  const expectedSendInviteEmailRequested = expected?.sendInviteEmailRequested;
  const expectedInviteRedirectTo = expected?.inviteRedirectTo;
  const inviteRedirectMatchesReadback = (readbackValue: string | null | undefined) => {
    if (expectedInviteRedirectTo === undefined) return true;
    if (expectedInviteRedirectTo === null) return readbackValue == null;
    if (readbackValue === expectedInviteRedirectTo) return true;
    const normalizeRootUrl = (value: string | null | undefined) => {
      const raw = asNonEmptyString(value);
      if (!raw) return null;
      try {
        const parsed = new URL(raw);
        if (parsed.pathname === '/' && !parsed.search && !parsed.hash) return parsed.origin;
      } catch {
        return raw;
      }
      return raw;
    };
    return normalizeRootUrl(readbackValue) === normalizeRootUrl(expectedInviteRedirectTo);
  };
  const hasOwn = (record: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(record, key);
  const boolMatches = (value: unknown, expectedValue: boolean | null | undefined) => {
    if (expectedValue == null) return true;
    if (typeof value === 'boolean') return value === expectedValue;
    const raw = asNonEmptyString(value)?.toLowerCase();
    if (raw === 'true' || raw === 't' || raw === '1' || raw === 'yes') return expectedValue === true;
    if (raw === 'false' || raw === 'f' || raw === '0' || raw === 'no') return expectedValue === false;
    return false;
  };
  let match: Record<string, unknown> | undefined;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const live = await liveRpc<Record<string, unknown>>('ui_list_user_security_actions_v1', {
      p_target_user_id: targetUserId,
      p_limit: 5,
    });
    if (!live) throw new Error(`${rpcName} user security action readback requires a live backend`);
    const rows = normalizeLiveListResult<Record<string, unknown>>(live.data, 0, 5).rows;
    match = rows.find((row) => {
      const inputs = objectRecord(row.decision_inputs);
      const intentId =
        asNonEmptyString(row.password_reset_intent_id) ??
        asNonEmptyString(inputs.password_reset_intent_id);
      const targetMatches =
        asNonEmptyString(row.resource_id) === targetUserId ||
        asNonEmptyString(inputs.target_user_id) === targetUserId;
      const pointMatches = asNonEmptyString(row.decision_point) === decisionPoint;
      const intentMatches = !expectedIntentId || intentId === expectedIntentId;
      const decisionMatches = !expectedDecisionId || asNonEmptyString(row.id) === expectedDecisionId;
      const correlationMatches = !expectedCorrelationId || asNonEmptyString(row.correlation_id) === expectedCorrelationId;
      const roleKey =
        asNonEmptyString(row.role_key) ??
        asNonEmptyString(inputs.role_key);
      const readbackAssignmentId =
        asNonEmptyString(inputs.rbac_user_role_assignment_id) ??
        asNonEmptyString(inputs.user_role_assignment_id) ??
        asNonEmptyString(inputs.assignment_id);
      const resourceType = asNonEmptyString(row.resource_type);
      const resourceId = asNonEmptyString(row.resource_id);
      const rowCarriesAssignmentResource =
        resourceType === 'rbac_user_role_assignment' ||
        resourceType === 'user_role_assignment' ||
        resourceType === 'role_assignment';
      const assignmentMatches =
        !expectedAssignmentId ||
        readbackAssignmentId === expectedAssignmentId ||
        (rowCarriesAssignmentResource && resourceId === expectedAssignmentId) ||
        (!readbackAssignmentId && !rowCarriesAssignmentResource);
      if (expected?.scopeNodeId !== undefined) {
        const absent = expected.assignmentId === null;
        if ((inputs.scope_node_id ?? null) !== expected.scopeNodeId ||
          (absent && (resourceType !== 'user' || resourceId !== targetUserId || inputs.scope_node_id !== expected.scopeNodeId ||
            (!isRoleUuid(expected.organizationId) || row.organization_id !== expected.organizationId) ||
            inputs.noop_reason !== (result.role_id === undefined ? 'role_key_not_found' : undefined))) ||
          ((absent || expected.scopeNodeId) && ((inputs.effective_to ?? null) !== (result.effective_to ?? null) ||
            inputs.effective_from !== result.effective_from || inputs.idempotent_no_op !== result.idempotent_no_op ||
            row.decision_outcome !== result.action || inputs.role_id !== result.role_id ||
            inputs.target_user_id !== targetUserId || inputs.role_key !== expectedRoleKey)) ||
          ('scope_node_id' in row && row.scope_node_id !== expected.scopeNodeId) ||
          (rowCarriesAssignmentResource && resourceId !== expectedAssignmentId) ||
          (!absent && expected.scopeNodeId && !rowCarriesAssignmentResource && !readbackAssignmentId) ||
          (readbackAssignmentId && readbackAssignmentId !== expectedAssignmentId)) return false;
      }
      const roleMatches = !expectedRoleKey || roleKey === expectedRoleKey;
      const inviteEmail =
        asNonEmptyString(row.invite_email)?.toLowerCase() ??
        asNonEmptyString(inputs.email)?.toLowerCase();
      const inviteEmailMatches = !expectedInviteEmail || inviteEmail === expectedInviteEmail;
      const inviteEmailSentMatches = boolMatches(
        row.invite_email_sent ?? inputs.invite_email_sent,
        expectedInviteEmailSent,
      );
      const sendInviteEmailMatches = boolMatches(
        row.send_invite_email_requested ?? inputs.send_invite_email_requested,
        expectedSendInviteEmailRequested,
      );
      const readbackRedirect =
        asNonEmptyString(row.invite_redirect_to) ??
        asNonEmptyString(inputs.invite_redirect_to);
      const inviteRedirectRecorded =
        hasOwn(inputs, 'invite_redirect_to') ||
        asNonEmptyString(row.invite_redirect_to) != null;
      const inviteRedirectMatches =
        expectedInviteRedirectTo === undefined ||
        (expectedInviteRedirectTo === null
          ? inviteRedirectRecorded && readbackRedirect == null
          : inviteRedirectMatchesReadback(readbackRedirect));
      return targetMatches &&
        pointMatches &&
        intentMatches &&
        decisionMatches &&
        correlationMatches &&
        assignmentMatches &&
        roleMatches &&
        inviteEmailMatches &&
        inviteEmailSentMatches &&
        sendInviteEmailMatches &&
        inviteRedirectMatches;
    });
    if (match) break;
    if (attempt < 4) await delay(300);
  }
  if (!match) {
    throw new Error(`${rpcName} backend readback missing user security action`);
  }
  const expectedReason = asNonEmptyString(actionReason);
  if (expectedReason) {
    const inputs = objectRecord(match.decision_inputs);
    const readbackReason =
      asNonEmptyString(match.action_reason) ??
      asNonEmptyString(match.decision_reason) ??
      asNonEmptyString(inputs.reason);
    if (readbackReason !== expectedReason) {
      throw new Error(`${rpcName} backend readback missing persisted action reason`);
    }
  }
  return match;
}

export async function requireLiveUserRoleAssignmentReadback(
  rpcName: string,
  targetUserId: string,
  roleKey?: string | null,
  assignmentId?: string | null,
  directory?: Record<string, unknown> | null,
  expectedStatus: 'active' | 'revoked' = 'active',
): Promise<void> {
  const normalizedRoleKey = asNonEmptyString(roleKey);
  await requireLiveRbacAssignmentReadback(rpcName, {
    assignmentId,
    targetUserId,
    roleKey: normalizedRoleKey,
    expectedStatus,
  });
  if (normalizedRoleKey && directory) {
    const activeRoleKeys = Array.isArray(directory.active_role_keys)
      ? directory.active_role_keys.map((value) => String(value))
      : [];
    if (expectedStatus === 'active' && activeRoleKeys.length > 0 && !activeRoleKeys.includes(normalizedRoleKey)) {
      throw new Error(`${rpcName} backend readback missing active role ${normalizedRoleKey}`);
    }
    if (expectedStatus === 'revoked' && activeRoleKeys.includes(normalizedRoleKey)) {
      throw new Error(`${rpcName} backend readback still has active role ${normalizedRoleKey}`);
    }
  }
}

async function requireLiveRbacRoleReadback(
  rpcName: string,
  roleId: string,
  options: {
    args?: Record<string, unknown>;
    assertMutableFields?: boolean;
    requireInactive?: boolean;
    requireAssignmentsRevoked?: boolean;
  } = {},
): Promise<{
  role: Record<string, unknown>;
  summary: Record<string, unknown>;
}> {
  const role = await requireLiveResourceReadback('rbac_roles', roleId, rpcName);
  const summary = await requireLiveResourceReadback('rbac_role_summary', roleId, rpcName);
  const args = options.args ?? {};
  const expectedOrganizationId = asNonEmptyString(args.organization_id);
  if (expectedOrganizationId) assertReadbackValue(role.organization_id, expectedOrganizationId, 'rbac_roles.organization_id', rpcName);

  const expectedKey = asNonEmptyString(args.key);
  if (expectedKey) assertReadbackValue(role.key, expectedKey, 'rbac_roles.key', rpcName);

  if (options.assertMutableFields) {
    const expectedName = asNonEmptyString(args.name);
    if (expectedName) assertReadbackValue(role.name, expectedName, 'rbac_roles.name', rpcName);
    if (Object.prototype.hasOwnProperty.call(args, 'description')) {
      assertReadbackValue(
        role.description ?? null,
        asNonEmptyString(args.description),
        'rbac_roles.description',
        rpcName,
      );
    }
    if (Object.prototype.hasOwnProperty.call(args, 'is_active')) {
      assertReadbackValue(Boolean(role.is_active), Boolean(args.is_active), 'rbac_roles.is_active', rpcName);
    }
  }

  if (options.requireInactive) {
    if (role.is_active !== false || summary.is_active !== false) {
      throw new Error(`${rpcName} backend readback role ${roleId} is still active`);
    }
  }

  if (options.requireAssignmentsRevoked) {
    const assignments = await readLiveResourceListReadback('rbac_user_role_assignments', { role_id: roleId }, rpcName);
    const active = assignments.filter((row) => !asNonEmptyString(row.revoked_at));
    if (active.length > 0) {
      throw new Error(`${rpcName} backend readback role ${roleId} still has active assignments`);
    }
  }

  return { role, summary };
}

async function requireLiveRbacAssignmentReadback(
  rpcName: string,
  {
    assignmentId,
    targetUserId,
    roleId,
    roleKey,
    expectedStatus,
    scopeNodeId,
    receipt,
    organizationId,
  }: {
    scopeNodeId?: string | null;
    receipt?: ResourceRow;
    organizationId?: string;
    assignmentId?: string | null;
    targetUserId?: string | null;
    roleId?: string | null;
    roleKey?: string | null;
    expectedStatus?: 'active' | 'revoked';
  },
): Promise<void> {
  const normalizedAssignmentId = asNonEmptyString(assignmentId);
  const normalizedTargetUserId = asNonEmptyString(targetUserId);
  const normalizedRoleId = asNonEmptyString(roleId);
  const normalizedRoleKey = asNonEmptyString(roleKey);
  let assignmentRows: Array<Record<string, unknown>> = [];
  if (normalizedAssignmentId) {
    assignmentRows = [
      await requireLiveResourceReadback('rbac_user_role_assignments', normalizedAssignmentId, rpcName),
    ];
  } else if (normalizedTargetUserId) {
    assignmentRows = await readLiveResourceListReadback(
      'rbac_user_role_assignments',
      { user_id: normalizedTargetUserId },
      rpcName,
    );
  } else {
    throw new Error(`${rpcName} backend readback missing rbac assignment target`);
  }

  const scopedRows = assignmentRows.filter((row) => {
    if (normalizedAssignmentId) assertReadbackValue(row.id, normalizedAssignmentId, 'assignment.id', rpcName);
    if (scopeNodeId !== undefined) {
      assertReadbackValue(row.scope_node_id ?? null, scopeNodeId, 'assignment.scope_node_id', rpcName);
      if (organizationId) assertReadbackValue(row.organization_id, organizationId, 'assignment.organization_id', rpcName);
      if (receipt && ('scope_node_id' in receipt || 'effective_from' in receipt || 'effective_to' in receipt) &&
          (typeof receipt.effective_from !== 'string' || !Number.isFinite(Date.parse(receipt.effective_from)) ||
           row.effective_from !== receipt.effective_from || (row.effective_to ?? null) !== (receipt.effective_to ?? null))) {
        throw new Error(rpcName + ' conflicting assignment window');
      }
      if (scopeNodeId && (expectedStatus === 'active' ? row.revoked_at !== null :
        !Number.isFinite(Date.parse(String(row.revoked_at))))) throw new Error(rpcName + ' invalid assignment state');
    }
    const roleIdMatches = !normalizedRoleId || asNonEmptyString(row.role_id) === normalizedRoleId;
    const roleKeyMatches = !normalizedRoleKey || asNonEmptyString(row.role_key) === normalizedRoleKey;
    return roleIdMatches && roleKeyMatches;
  });

  if (expectedStatus === 'active') {
    const now = Date.now();
    const active = scopedRows.find((row) => !asNonEmptyString(row.revoked_at) && inRoleWindow(row, now));
    if (!active) {
      throw new Error(`${rpcName} backend readback missing active rbac assignment`);
    }
  } else if (expectedStatus === 'revoked') {
    if (!scopedRows.length) throw new Error(rpcName + ' backend readback missing revoked rbac assignment');
    const active = scopedRows.find((row) => !asNonEmptyString(row.revoked_at));
    if (active) {
      throw new Error(`${rpcName} backend readback assignment ${active.id ?? normalizedAssignmentId ?? normalizedTargetUserId} is still active`);
    }
  } else if (scopedRows.length === 0) {
    throw new Error(`${rpcName} backend readback missing rbac assignment`);
  }

  for (const row of scopedRows) {
    if (normalizedTargetUserId) assertReadbackValue(row.user_id, normalizedTargetUserId, 'rbac_user_role_assignments.user_id', rpcName);
    if (normalizedRoleId) assertReadbackValue(row.role_id, normalizedRoleId, 'rbac_user_role_assignments.role_id', rpcName);
    if (normalizedRoleKey) assertReadbackValue(row.role_key, normalizedRoleKey, 'rbac_user_role_assignments.role_key', rpcName);
  }

  const readbackRoleId =
    assignmentRows
      .map((row) => asNonEmptyString(row.role_id) ?? asNonEmptyString(row.rbac_role_id))
      .find(Boolean) ?? normalizedRoleId ?? null;
  if (readbackRoleId) {
    await requireLiveRbacRoleReadback(rpcName, readbackRoleId);
  }
}

function normalizeRbacTemplateProvisionRoles(
  rec: Record<string, unknown>,
  args: Record<string, unknown>,
): RbacTemplateProvisionRoleResult[] {
  const rows = Array.isArray(rec.rbac_roles)
    ? (rec.rbac_roles as RbacTemplateProvisionRoleResult[])
    : [];
  if (rows.length > 0) return rows;
  const roleId =
    asNonEmptyString(rec.rbac_role_id) ??
    asNonEmptyString(rec.role_id) ??
    asNonEmptyString(rec.id);
  if (!roleId) return [];
  const templateKey =
    asNonEmptyString(args.template_key) ??
    (Array.isArray(args.template_keys)
      ? args.template_keys.map(asNonEmptyString).find(Boolean)
      : null);
  return [{ role_id: roleId, template_key: templateKey ?? null }];
}

function normalizeRbacPermissionValues(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asNonEmptyString(item))
    .filter((item): item is string => Boolean(item))
    .map((item) => item.trim())
    .sort((a, b) => a.localeCompare(b));
}

async function requireLiveRbacTemplatePermissionReadback(
  rpcName: string,
  templateKey: string,
  roleSummary: Record<string, unknown>,
): Promise<void> {
  const templateRows = await requireLiveResourceListReadback(
    'rbac_role_templates',
    { key: templateKey },
    rpcName,
  );
  const template = templateRows.find((row) => asNonEmptyString(row.key) === templateKey);
  if (!template) {
    throw new Error(`${rpcName} backend readback missing rbac_role_templates:${templateKey}`);
  }

  const expectedValues = normalizeRbacPermissionValues(template.permission_values);
  const actualValues = normalizeRbacPermissionValues(roleSummary.permission_values);
  const expectedCount =
    typeof template.permission_count === 'number'
      ? template.permission_count
      : expectedValues.length;
  const actualCount =
    typeof roleSummary.permission_count === 'number'
      ? roleSummary.permission_count
      : actualValues.length;
  if (expectedCount > 0 && actualCount < expectedCount) {
    throw new Error(`${rpcName} backend readback role ${templateKey} has fewer permissions than its template`);
  }
  if (expectedValues.length > 0) {
    const actualSet = new Set(actualValues);
    const missing = expectedValues.filter((permission) => !actualSet.has(permission));
    if (missing.length > 0) {
      throw new Error(`${rpcName} backend readback role ${templateKey} missing template permissions: ${missing.join(', ')}`);
    }
  }
}

export async function requireLiveRbacTemplateProvisionReadback(
  rpcName: string,
  result: Record<string, unknown>,
  args: Record<string, unknown>,
): Promise<void> {
  const roles = normalizeRbacTemplateProvisionRoles(result, args);
  if (roles.length === 0) {
    throw new Error(`${rpcName} did not return provisioned RBAC role evidence`);
  }

  for (const provisioned of roles) {
    const roleId =
      asNonEmptyString(provisioned.role_id) ??
      asNonEmptyString(provisioned.rbac_role_id);
    if (!roleId) {
      throw new Error(`${rpcName} did not return provisioned RBAC role id`);
    }
    const { role, summary } = await requireLiveRbacRoleReadback(rpcName, roleId);
    const templateKey = asNonEmptyString(provisioned.template_key);
    if (templateKey) {
      const roleKey = asNonEmptyString(role.key) ?? asNonEmptyString(summary.key);
      if (roleKey !== templateKey) {
        throw new Error(`${rpcName} backend readback role ${roleId} did not match template ${templateKey}`);
      }
      await requireLiveRbacTemplatePermissionReadback(rpcName, templateKey, summary);
    }
  }
}

function resolveOpsAlertReadbackId(
  result: Record<string, unknown>,
  args: Record<string, unknown>,
  rpcName: string,
): string {
  const alertId =
    asNonEmptyString(result.ops_alert_id) ??
    asNonEmptyString(result.id) ??
    asNonEmptyString(args.ops_alert_id);
  if (!alertId) {
    throw new Error(`${rpcName} did not expose ops_alert_id for backend readback`);
  }
  return alertId;
}

function requireOpsAlertReadbackTimestamp(
  row: Record<string, unknown>,
  field: 'acknowledged_at' | 'resolved_at',
  alertId: string,
  rpcName: string,
): void {
  if (!asNonEmptyString(row[field])) {
    throw new Error(`${rpcName} backend readback missing ${field} for ops_alerts:${alertId}`);
  }
}

export async function requireLiveOpsAlertReadback(
  rpcName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  field: 'acknowledged_at' | 'resolved_at',
): Promise<void> {
  if (!liveRpcTarget()) return;
  const alertId = resolveOpsAlertReadbackId(result, args, rpcName);
  const row = await requireLiveResourceReadback('ops_alerts', alertId, rpcName);
  requireOpsAlertReadbackTimestamp(row, field, alertId, rpcName);
  if (field === 'resolved_at') {
    const expectedNotes = asNonEmptyString(args.resolution_notes);
    if (expectedNotes && asNonEmptyString(row.resolution_notes) !== expectedNotes) {
      throw new Error(`${rpcName} backend readback resolution_notes mismatch for ops_alerts:${alertId}`);
    }
  }
}

function readCapabilityGrantReadback(
  result: Record<string, unknown>,
): Record<string, unknown> | null {
  const readback = result.request_readback;
  return readback && typeof readback === 'object' && !Array.isArray(readback)
    ? readback as Record<string, unknown>
    : null;
}

function requireCapabilityGrantReadbackMatch(
  readback: Record<string, unknown>,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): void {
  const requestId =
    asNonEmptyString(readback.id)
      ?? asNonEmptyString(readback.capability_grant_request_id);
  if (!requestId) {
    throw new Error('request_capability_grant_v1 backend readback missing capability_grant_requests.id');
  }
  const returnedRequestId = asNonEmptyString(result.capability_grant_request_id);
  if (returnedRequestId && returnedRequestId !== requestId) {
    throw new Error('request_capability_grant_v1 backend readback request id mismatch');
  }

  const expectedCapability = asNonEmptyString(args.capability_key);
  if (expectedCapability && asNonEmptyString(readback.capability_key) !== expectedCapability) {
    throw new Error('request_capability_grant_v1 backend readback mismatch for capability_key');
  }

  const expectedScopeType = asNonEmptyString(args.scope_type) ?? 'tenant';
  if (asNonEmptyString(readback.scope_type) !== expectedScopeType) {
    throw new Error('request_capability_grant_v1 backend readback mismatch for scope_type');
  }

  const expectedScopeId = asNonEmptyString(args.scope_id);
  if (expectedScopeId && asNonEmptyString(readback.scope_id) !== expectedScopeId) {
    throw new Error('request_capability_grant_v1 backend readback mismatch for scope_id');
  }

  const expectedReason = asNonEmptyString(args.reason);
  if (expectedReason && asNonEmptyString(readback.reason) !== expectedReason) {
    throw new Error('request_capability_grant_v1 backend readback mismatch for reason');
  }

  const expectedDuration = args.duration_hours;
  if (expectedDuration !== undefined && expectedDuration !== null && String(expectedDuration).trim() !== '') {
    const readbackDuration = readback.duration_hours;
    if (Number(readbackDuration) !== Number(expectedDuration)) {
      throw new Error('request_capability_grant_v1 backend readback mismatch for duration_hours');
    }
  }

  if (asNonEmptyString(readback.status) !== 'pending') {
    throw new Error('request_capability_grant_v1 backend readback status is not pending');
  }
}

export function requireLiveCapabilityGrantReadback(
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): void {
  if (!liveRpcTarget()) return;
  const readback = readCapabilityGrantReadback(result);
  if (!readback) {
    throw new Error('request_capability_grant_v1 did not return capability_grant_requests readback');
  }
  requireCapabilityGrantReadbackMatch(readback, args, result);
}

function requireCapabilityGrantReviewReadbackMatch(
  readback: Record<string, unknown>,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): { requestId: string; decision: string } {
  const rpcName = 'ui_review_capability_grant_request_v1';
  const requestId =
    asNonEmptyString(readback.id)
      ?? asNonEmptyString(readback.capability_grant_request_id)
      ?? asNonEmptyString(result.capability_grant_request_id);
  if (!requestId) {
    throw new Error(`${rpcName} backend readback missing capability_grant_requests.id`);
  }
  const expectedRequestId =
    asNonEmptyString(args.request_id)
      ?? asNonEmptyString(args.capability_grant_request_id)
      ?? asNonEmptyString(result.capability_grant_request_id);
  if (expectedRequestId && expectedRequestId !== requestId) {
    throw new Error(`${rpcName} backend readback request id mismatch`);
  }

  const rawDecision = asNonEmptyString(args.decision) ?? asNonEmptyString(args.status);
  const normalizedDecision =
    rawDecision && ['approve', 'approved'].includes(rawDecision.toLowerCase())
      ? 'approved'
      : rawDecision && ['deny', 'denied', 'reject', 'rejected'].includes(rawDecision.toLowerCase())
        ? 'denied'
        : asNonEmptyString(result.status);
  if (!normalizedDecision || !['approved', 'denied'].includes(normalizedDecision)) {
    throw new Error(`${rpcName} backend readback invalid expected decision`);
  }

  if (asNonEmptyString(readback.status) !== normalizedDecision) {
    throw new Error(`${rpcName} backend readback status mismatch`);
  }

  const expectedNotes = asNonEmptyString(args.decision_notes) ?? asNonEmptyString(args.notes);
  if (expectedNotes && asNonEmptyString(readback.decision_notes) !== expectedNotes) {
    throw new Error(`${rpcName} backend readback decision_notes mismatch`);
  }

  const readbackCorrelation = asNonEmptyString(readback.correlation_id);
  const resultCorrelation = asNonEmptyString(result.correlation_id);
  if (resultCorrelation && readbackCorrelation !== resultCorrelation) {
    throw new Error(`${rpcName} backend readback correlation_id mismatch`);
  }

  if (normalizedDecision === 'approved') {
    const roleId = asNonEmptyString(result.rbac_role_id) ?? asNonEmptyString(readback.approved_role_id);
    const assignmentId =
      asNonEmptyString(result.rbac_user_role_assignment_id)
      ?? asNonEmptyString(readback.approved_assignment_id);
    if (!roleId) {
      throw new Error(`${rpcName} approved readback missing rbac_role_id`);
    }
    if (!assignmentId) {
      throw new Error(`${rpcName} approved readback missing rbac_user_role_assignment_id`);
    }
  }

  return { requestId, decision: normalizedDecision };
}

export async function requireLiveCapabilityGrantReviewReadback(
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): Promise<void> {
  if (!liveRpcTarget()) return;
  const readback = readCapabilityGrantReadback(result);
  if (!readback) {
    throw new Error('ui_review_capability_grant_request_v1 did not return capability_grant_requests readback');
  }
  const { requestId, decision } = requireCapabilityGrantReviewReadbackMatch(readback, args, result);
  const row = await requireLiveResourceReadback(
    'capability_grant_requests',
    requestId,
    'ui_review_capability_grant_request_v1',
  );
  if (asNonEmptyString(row.status) !== decision) {
    throw new Error('ui_review_capability_grant_request_v1 backend resource readback status mismatch');
  }
}

function normalizeReadinessScopeType(scopeType?: string | null): UiOnboardingReadiness['scope_type'] {
  if (scopeType === 'global' || scopeType === 'tenant' || scopeType === 'client' || scopeType === 'sender') {
    return scopeType;
  }
  return 'tenant';
}

function buildSeedOnboardingReadiness(
  scopeType?: string | null,
  scopeId?: string | null,
): UiOnboardingReadiness {
  const normalizedScopeType = normalizeReadinessScopeType(scopeType);
  const settingsRows = ((seed.settings_category_registry ?? []) as unknown[]).filter(Boolean);
  const workflowRows = ((seed.workflow_bindings ?? []) as unknown[]).filter(Boolean);
  const pluginRows = ((seed.integration_plugins ?? []) as Array<Record<string, unknown>>).filter(Boolean);
  const pluginItems = pluginRows.map((plugin) => ({
    plugin_key: String(plugin.plugin_key ?? plugin.key ?? plugin.id ?? 'plugin'),
    plugin_name: String(plugin.name ?? plugin.plugin_name ?? plugin.plugin_key ?? plugin.id ?? 'Plugin'),
    status: String(plugin.status ?? 'healthy'),
    activation_mode: String(plugin.activation_mode ?? plugin.mode ?? 'auto_activate'),
    enabled: typeof plugin.enabled === 'boolean' ? plugin.enabled : true,
    credentials_status: String(plugin.credentials_status ?? 'healthy'),
    blocking: false,
  }));

  return {
    scope_type: normalizedScopeType,
    scope_id: scopeId ?? (normalizedScopeType === 'tenant' ? state.user.organization_id : null),
    organization_id: state.user.organization_id || null,
    generated_at: new Date().toISOString(),
    overall_status: 'healthy',
    healthy: true,
    settings_defaults: {
      status: 'healthy',
      healthy: true,
      required_count: settingsRows.length,
      present_count: settingsRows.length,
      missing_categories: [],
    },
    workflow_bindings: {
      status: 'healthy',
      healthy: true,
      baseline_profile: 'default',
      required_count: workflowRows.length,
      present_count: workflowRows.length,
      missing_stages: [],
    },
    integration_plugins: {
      status: 'healthy',
      healthy: true,
      baseline_profile: 'default',
      required_count: pluginItems.length,
      healthy_count: pluginItems.length,
      pending_credentials_count: 0,
      blocking_count: 0,
      items: pluginItems,
    },
    blocking_findings: [],
  };
}

export async function ui_get_onboarding_readiness_v1(
  argsOrScopeType?: { scope_type?: string | null; scope_id?: string | null } | string | null,
  scopeIdArg?: string | null,
): Promise<UiOnboardingReadiness> {
  const scopeType =
    typeof argsOrScopeType === 'object' && argsOrScopeType !== null
      ? argsOrScopeType.scope_type
      : argsOrScopeType;
  const scopeId =
    typeof argsOrScopeType === 'object' && argsOrScopeType !== null
      ? argsOrScopeType.scope_id
      : scopeIdArg;
  const live = await liveRpc<UiOnboardingReadiness>('ui_get_onboarding_readiness_v1', {
    p_scope_type: normalizeReadinessScopeType(scopeType),
    p_scope_id: scopeId ?? null,
  });
  if (live) {
    if (!live.data) throw new Error('ui_get_onboarding_readiness_v1 returned no readiness snapshot');
    return live.data;
  }

  await sleep(30);
  return buildSeedOnboardingReadiness(scopeType, scopeId);
}

export async function ui_execute_onboarding_bootstrap_v1(args: {
  scope_type?: string | null;
  scope_id?: string | null;
}): Promise<Record<string, unknown>> {
  const scopeType = normalizeReadinessScopeType(args.scope_type);
  const scopeId = asNonEmptyString(args.scope_id);
  const live = await liveRpc<Record<string, unknown>>('ui_execute_onboarding_bootstrap_v1', {
    p_scope_type: scopeType,
    p_scope_id: scopeId,
  });
  if (live) {
    const rec = requireLiveMutationResult(live.data, 'ui_execute_onboarding_bootstrap_v1', [
      'readiness',
      'bootstrap_run_id',
      'workflow_run_id',
    ]);
    return {
      ...rec,
      ok: true,
      scope_type: String(rec.scope_type ?? scopeType),
      scope_id: String(rec.scope_id ?? scopeId),
    };
  }

  await sleep(30);
  return {
    ok: true,
    scope_type: scopeType,
    scope_id: scopeId,
    readiness: buildSeedOnboardingReadiness(scopeType, scopeId),
  };
}

export async function requireLiveUserLifecycleReadback(
  rpcName: string,
  targetUserId: string,
): Promise<{
  user: Record<string, unknown> | null;
  directory: Record<string, unknown> | null;
}> {
  if (!liveRpcTarget()) return { user: null, directory: null };
  const user = await requireLiveResourceReadback('users', targetUserId, rpcName);
  const directory = await requireLiveResourceReadback('user_directory', targetUserId, rpcName);
  return { user, directory };
}

// ----------- Phase C6 PLATFORM mutations (alerts, feature flags, access, organizations) -----------

// PLATFORM/alerts
export const create_alert_rule_v1 = (args: Record<string, unknown>) =>
  phaseC6Rpc('create_alert_rule_v1', args, 'alert_rule');

export const update_alert_rule_v1 = (args: Record<string, unknown>) =>
  phaseC6Rpc('update_alert_rule_v1', args, 'alert_rule');

export const pause_alert_rule_v1 = (args: Record<string, unknown>) =>
  phaseC6Rpc('pause_alert_rule_v1', args, 'alert_rule');

export const resume_alert_rule_v1 = (args: Record<string, unknown>) =>
  phaseC6Rpc('resume_alert_rule_v1', args, 'alert_rule');

export const delete_alert_rule_v1 = (args: Record<string, unknown>) =>
  phaseC6Rpc('delete_alert_rule_v1', args, 'alert_rule');

export const test_alert_rule_v1 = (args: Record<string, unknown>) =>
  phaseC6Rpc('test_alert_rule_v1', args, 'alert_rule');

export async function acknowledge_ops_alert_v1(args: Record<string, unknown>) {
  const result = await phaseC6Rpc('acknowledge_ops_alert_v1', args, 'ops_alert');
  await requireLiveOpsAlertReadback('acknowledge_ops_alert_v1', args, result, 'acknowledged_at');
  return result;
}

export async function resolve_ops_alert_v1(args: Record<string, unknown>) {
  const result = await phaseC6Rpc('resolve_ops_alert_v1', args, 'ops_alert');
  await requireLiveOpsAlertReadback('resolve_ops_alert_v1', args, result, 'resolved_at');
  return result;
}

// PLATFORM/access — replaces PREVIEW chip
export async function request_capability_grant_v1(
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await phaseC6Rpc('request_capability_grant_v1', args, 'capability_grant_request');
  requireLiveCapabilityGrantReadback(args, result);
  return result;
}

export async function ui_review_capability_grant_request_v1(
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await phaseC6Rpc(
    'ui_review_capability_grant_request_v1',
    args,
    'capability_grant_request',
  );
  await requireLiveCapabilityGrantReviewReadback(args, result);
  return result;
}

export async function provision_rbac_roles_from_templates_v1(
  args: Record<string, unknown>,
): Promise<RbacTemplateProvisionMutationResult> {
  const result = await phaseC6Rpc('provision_rbac_roles_from_templates_v1', args, 'rbac_role');
  if (liveRpcTarget()) {
    await requireLiveRbacTemplateProvisionReadback(
      'provision_rbac_roles_from_templates_v1',
      result,
      args,
    );
  }
  return result as RbacTemplateProvisionMutationResult;
}

export async function revoke_session_v1(
  args: DataSourceRevokeSessionArgs,
): Promise<Record<string, unknown>> {
  const reason = asNonEmptyString(args.reason);
  if (!reason) throw new Error('revoke_session_v1 requires reason');
  const rpcArgs = { ...args, reason };
  const result = await phaseC6Rpc('revoke_session_v1', rpcArgs, 'revocation_audit');
  // The RPC ends the session before it answers, so its answer is the evidence. Reading back would fail with 401
  // when users end the session they are using.
  if (liveRpcTarget() && asNonEmptyString(result.status) !== 'completed') {
    throw new Error('revoke_session_v1 did not end the session');
  }
  const client = getSupabaseClient();
  if (!client) {
    const targetUserId = rpcArgs.target_user_id;
    const sessionId = rpcArgs.session_id;
    const sessions = (seed as { user_sessions?: Array<Record<string, unknown>> })
      .user_sessions;
    if (Array.isArray(sessions)) {
      const now = new Date().toISOString();
      sessions.forEach((row) => {
        if (row.user_id !== targetUserId) return;
        if (sessionId != null && row.id !== sessionId) return;
        row.revocation_status = 'completed';
        row.revocation_reason = reason;
        row.revocation_requested_at = now;
        row.revocation_processed_at = now;
      });
    }
  }
  return {
    ok: true,
    target_user_id: rpcArgs.target_user_id,
    ...result,
    status: 'completed',
  };
}

export async function grant_user_role_v1(
  args: DataSourceGrantUserRoleArgs,
): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = await writeRole('grant_user_role_v1', args);
  return { ok: true, target_user_id: args.target_user_id, role_key: args.role_key, ...result };
}

export async function revoke_user_role_v1(
  args: DataSourceRevokeUserRoleArgs,
): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = await writeRole('revoke_user_role_v1', args);
  return { ok: true, target_user_id: args.target_user_id, role_key: args.role_key, ...result };
}

export async function suspend_user_v1(
  args: DataSourceSuspendUserArgs,
): Promise<Record<string, unknown>> {
  const targetUserId = asNonEmptyString(args.target_user_id) ?? asNonEmptyString(args.user_id);
  if (!targetUserId) throw new Error('suspend_user_v1 requires target_user_id');
  const rpcArgs = { ...args, target_user_id: targetUserId };
  const result = await phaseC6Rpc('suspend_user_v1', rpcArgs, 'user');
  const readback = await requireLiveUserLifecycleReadback('suspend_user_v1', targetUserId);
  if (liveRpcTarget()) {
    await requireLiveUserSecurityActionReadback(
      'suspend_user_v1',
      targetUserId,
      'suspend_user_v1',
      result,
      rpcArgs.reason,
    );
  }
  // In-memory mode: mirror canonical `users.status='suspended'` so the optimistic
  // refresh + AppGuard suspended-branch check stays consistent without round-trip.
  const client = getSupabaseClient();
  if (!client) {
    const users = (seed as { users?: Array<Record<string, unknown>> }).users;
    if (Array.isArray(users)) {
      const target = users.find((u) => u.id === targetUserId);
      if (target) target.status = 'suspended';
    }
  }
  if (readback.user) {
    return {
      ok: true,
      target_user_id: targetUserId,
      ...result,
      status: readback.user.status ?? result.status,
    };
  }
  return { ok: true, target_user_id: targetUserId, status: 'suspended', ...result };
}

export async function reactivate_user_v1(
  args: DataSourceReactivateUserArgs,
): Promise<Record<string, unknown>> {
  const targetUserId = asNonEmptyString(args.target_user_id) ?? asNonEmptyString(args.user_id);
  if (!targetUserId) throw new Error('reactivate_user_v1 requires target_user_id');
  const rpcArgs = { ...args, target_user_id: targetUserId };
  const result = await phaseC6Rpc('reactivate_user_v1', rpcArgs, 'user');
  const readback = await requireLiveUserLifecycleReadback('reactivate_user_v1', targetUserId);
  if (liveRpcTarget()) {
    await requireLiveUserSecurityActionReadback(
      'reactivate_user_v1',
      targetUserId,
      'reactivate_user_v1',
      result,
      rpcArgs.reason,
    );
  }
  const client = getSupabaseClient();
  if (!client) {
    const users = (seed as { users?: Array<Record<string, unknown>> }).users;
    if (Array.isArray(users)) {
      const target = users.find((u) => u.id === targetUserId);
      if (target) target.status = 'active';
    }
  }
  if (readback.user) {
    return {
      ok: true,
      target_user_id: targetUserId,
      ...result,
      status: readback.user.status ?? result.status,
    };
  }
  return { ok: true, target_user_id: targetUserId, status: 'active', ...result };
}

export async function force_password_reset_v1(
  args: DataSourceForcePasswordResetArgs,
): Promise<Record<string, unknown>> {
  const reason = asNonEmptyString(args.reason);
  if (!reason) throw new Error('force_password_reset_v1 requires reason');
  const client = getSupabaseClient();
  if (!client) {
    const result = await phaseC6Rpc('force_password_reset_v1', { ...args, reason }, 'user');
    return { ...result, ok: true, target_user_id: args.target_user_id, email_sent: true };
  }
  // The Edge Function runs force_password_reset_v1 with this user's token, then sends the recovery email.
  const { data, error } = await client.functions.invoke<Record<string, unknown>>('user-password-reset', {
    body: { target_user_id: args.target_user_id, reason, redirect_to: hostedInviteRedirect() },
  });
  if (error) throw new Error(await readFunctionErrorMessage(error, 'password reset failed'));
  const { merged } = requireFunctionMutationResult(data, 'user-password-reset', ['password_reset_intent_id']);
  return merged;
}
