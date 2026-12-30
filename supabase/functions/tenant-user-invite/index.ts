import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { createEdgeResponseContext, extractToken, parseRequestBody, readEnv, withEdgeResponseContext } from "./_shared/mod.mjs";
import { AUTHENTICATED_BROWSER_CORS_HEADERS, resolveCorsPolicy } from "./_shared/cors.mjs";
import { AUTH_CALLBACK_PATH, resolveAuthCallbackUrl, resolveCallbackSurface } from "./_shared/auth-callback-origin.ts";

type JsonRecord = Record<string, unknown>;

const SUPABASE_URL = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const SUPABASE_ANON_KEY = readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]);
const SUPABASE_SERVICE_KEY = readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERVICE_ROLE_KEY",
]);
const EDGE_SUPABASE_SECRET_KEY = readEnv("EDGE_SUPABASE_SECRET_KEY", [
  "SUPABASE_SECRET_KEY",
]);
// Where an invitation link lands, chosen by target access_scope_type from server allowlists.
// Caller overrides are ignored unless they match the target surface's allowlist.
const CALLBACK_ORIGIN_CONFIG = {
  consoleV2Origin: readEnv("CONSOLE_V2_ORIGIN"),
  consoleV2AllowedOrigins: readEnv("CONSOLE_V2_ALLOWED_ORIGINS"),
  portalOrigin: readEnv("PORTAL_ORIGIN"),
  portalAllowedOrigins: readEnv("PORTAL_ALLOWED_ORIGINS"),
};
const INVITE_CALLBACK_PATH = AUTH_CALLBACK_PATH;

const resolveRequestCors = (req: Request) => resolveCorsPolicy(req, {
  hostedAllowedOrigins: readEnv("API_GATEWAY_CORS_ALLOW_ORIGINS"),
  localAllowedOrigins: readEnv("PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS"),
  allowedMethods: ["POST", "OPTIONS"],
  allowedHeaders: AUTHENTICATED_BROWSER_CORS_HEADERS,
});

const asString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

// One answer for every invitation that cannot go ahead. Naming the reason would tell the caller that an email
// already has a login or belongs to another organization.
const unavailable = (json: (status: number, body: JsonRecord, headers?: Record<string, string>) => Response) =>
  json(400, {
    ok: false,
    error: {
      code: "tenant_user_invite_unavailable",
      message: "This invitation could not be completed. Check the email, role and access, or contact support.",
    },
  });

const inviteRedirectUrl = (accessScopeType: string, callerRedirectTo?: unknown): string =>
  resolveAuthCallbackUrl({
    accessScopeType,
    callerRedirectTo,
    config: CALLBACK_ORIGIN_CONFIG,
    callbackPath: INVITE_CALLBACK_PATH,
  });

const randomPassword = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");

const isJwtLike = (value: string): boolean =>
  String(value || "").trim().split(".").length === 3;

const isUserAlreadyRegisteredError = (message: string): boolean => {
  const text = message.toLowerCase();
  return text.includes("already") && (text.includes("registered") || text.includes("exists"));
};

const findAuthUserIdByEmail = async (
  serviceClient: ReturnType<typeof createClient>,
  email: string,
): Promise<string> => {
  const target = email.trim().toLowerCase();
  if (!target) return "";
  const perPage = 200;
  for (let page = 1; page <= 10; page += 1) {
    const { data, error } = await serviceClient.auth.admin.listUsers({ page, perPage });
    if (error) return "";
    const users = Array.isArray(data?.users) ? data.users : [];
    const matched = users.find((candidate) => asString(candidate?.email).toLowerCase() === target);
    if (matched?.id) return asString(matched.id);
    if (users.length < perPage) break;
  }
  return "";
};

type AuthUserResult = {
  authUserId: string;
  inviteEmailSent: boolean;
  ownedByRequest: boolean;
};

const createUserClient = (token: string) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new Error("missing_supabase_public_configuration");
  }
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: "api" },
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY,
        "x-client-info": "console-v2-tenant-user-invite",
      },
    },
    accessToken: async () => token,
  });
};

const createServiceClient = () => {
  const serviceKey = asString(SUPABASE_SERVICE_KEY) || asString(EDGE_SUPABASE_SECRET_KEY);
  if (!SUPABASE_URL || !serviceKey) {
    throw new Error("missing_supabase_service_configuration");
  }
  const apiKeyHeader = serviceKey;
  return createClient(SUPABASE_URL, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: "api" },
    global: {
      headers: {
        apikey: apiKeyHeader,
        ...(isJwtLike(serviceKey) ? { Authorization: `Bearer ${serviceKey}` } : {}),
        "x-client-info": "console-v2-tenant-user-invite",
      },
    },
  });
};

// The login may have existed before the invitation, with a password chosen by whoever typed the email first.
// A new unknown password locks that person out and ends their sessions.
const replaceUnprovenPassword = async (
  serviceClient: ReturnType<typeof createClient>,
  authUserId: string,
): Promise<void> => {
  const { error } = await serviceClient.auth.admin.updateUserById(authUserId, { password: randomPassword() });
  if (error) throw new Error("invite_password_replace_failed");
};

// Runs before the invitation email: Auth cancels an emailed link when a password changes afterwards.
const replaceStrangerPassword = async (
  serviceClient: ReturnType<typeof createClient>,
  email: string,
): Promise<string> => {
  const { data, error } = await serviceClient.rpc("tenant_user_invite_unproven_login_v1", { p_email: email });
  if (error) throw new Error("invite_login_lookup_failed");
  const authUserId = asString(data);
  if (authUserId) await replaceUnprovenPassword(serviceClient, authUserId);
  return authUserId;
};

const ensureAuthUser = async (
  serviceClient: ReturnType<typeof createClient>,
  params: {
    email: string;
    fullName: string;
    organizationName: string;
    roleKey: string;
    inviteRedirectTo: string | null;
    sendInviteEmail: boolean;
  },
): Promise<AuthUserResult> => {
  const metadata = {
    full_name: params.fullName,
    organization_name: params.organizationName,
    role_key: params.roleKey,
    signup_source: "tenant_user_invite",
  };

  if (params.sendInviteEmail) {
    const existingAuthUserId = await findAuthUserIdByEmail(serviceClient, params.email);
    await replaceStrangerPassword(serviceClient, params.email);
    const { data, error } = await serviceClient.auth.admin.inviteUserByEmail(
      params.email,
      {
        ...(params.inviteRedirectTo ? { redirectTo: params.inviteRedirectTo } : {}),
        data: metadata,
      },
    );
    if (!error && data?.user?.id) {
      return { authUserId: asString(data.user.id), inviteEmailSent: true, ownedByRequest: !existingAuthUserId };
    }
    throw new Error("invite_user_failed");
  }

  const { data: created, error: createError } = await serviceClient.auth.admin.createUser({
    email: params.email,
    email_confirm: true,
    user_metadata: metadata,
  });

  if (!createError && created?.user?.id) {
    return { authUserId: asString(created.user.id), inviteEmailSent: false, ownedByRequest: true };
  }

  if (createError && isUserAlreadyRegisteredError(createError.message || "")) {
    const existing = await findAuthUserIdByEmail(serviceClient, params.email);
    if (existing) {
      await replaceUnprovenPassword(serviceClient, existing);
      return { authUserId: existing, inviteEmailSent: false, ownedByRequest: false };
    }
  }

  throw new Error("create_auth_user_failed");
};

const resendHostedInviteEmail = async (
  serviceClient: ReturnType<typeof createClient>,
  params: {
    email: string;
    fullName: string;
    organizationName: string;
    roleKey: string;
    inviteRedirectTo: string | null;
    existingUserId: string;
  },
): Promise<AuthUserResult> => {
  const metadata = {
    full_name: params.fullName,
    organization_name: params.organizationName,
    role_key: params.roleKey,
    signup_source: "tenant_user_invite",
    invite_recovery: true,
  };

  await replaceStrangerPassword(serviceClient, params.email);
  const { data, error } = await serviceClient.auth.admin.inviteUserByEmail(
    params.email,
    {
      ...(params.inviteRedirectTo ? { redirectTo: params.inviteRedirectTo } : {}),
      data: metadata,
    },
  );
  if (error) throw new Error("invite_user_resend_failed");

  return {
    authUserId: asString(data?.user?.id) || params.existingUserId,
    inviteEmailSent: true,
    ownedByRequest: false,
  };
};

const deleteOwnedAuthUser = async (
  serviceClient: ReturnType<typeof createClient>,
  authUser: AuthUserResult | undefined,
): Promise<boolean> => {
  if (!authUser?.ownedByRequest || authUser.inviteEmailSent || !authUser.authUserId) return true;
  try {
    const { error } = await serviceClient.auth.admin.deleteUser(authUser.authUserId);
    return !error;
  } catch {
    return false;
  }
};

type AppliedInviteResult = JsonRecord & {
  rbac_user_role_assignment_id?: string;
  created_user?: boolean;
  created_assignment?: boolean;
};

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request): Promise<Response> => {
  const corsPolicy = resolveRequestCors(req);
  const cors = corsPolicy.headers;
  const edge = createEdgeResponseContext(req, { baseHeaders: cors });
  const json = (status: number, body: JsonRecord, headers?: Record<string, string>) => {
    void headers;
    return edge.json(status, body);
  };
  if (corsPolicy.isCorsRequest && !corsPolicy.allowed) {
    if (corsPolicy.reason === "method_not_allowed" && req.method !== "OPTIONS") {
      return json(405, { ok: false, error: { code: "method_not_allowed" } }, cors);
    }
    return json(403, { ok: false, error: { code: "origin_not_allowed" } }, cors);
  }
  if (req.method === "OPTIONS") return edge.empty(204);
  if (req.method !== "POST") {
    return json(405, { ok: false, error: { code: "method_not_allowed" } }, cors);
  }

  const token = extractToken(req, {
    prefer: "authorization",
    allowWebhookHeader: false,
    allowQueryParam: false,
  });
  if (!token) {
    return json(401, { ok: false, error: { code: "missing_authorization" } }, cors);
  }

  let payload: JsonRecord;
  try {
    payload = (await parseRequestBody(req, { maxBytes: 16 * 1024 })).json as JsonRecord;
  } catch (error) {
    if ((error as { status?: number })?.status === 413) {
      return json(413, { ok: false, error: { code: "payload_too_large" } }, cors);
    }
    return json(400, { ok: false, error: { code: "invalid_json" } }, cors);
  }

  const email = asString(payload.email).toLowerCase();
  const fullName = asString(payload.full_name);
  const roleKey = asString(payload.role_key).toLowerCase();
  const accessScopeType = asString(payload.access_scope_type).toLowerCase() || "tenant";
  const accessScopeId = asString(payload.access_scope_id) || null;
  const organizationId = asString(payload.organization_id) || null;
  const sendInviteEmail = payload.send_invite_email !== false;
  const resendExistingInvite = payload.resend_existing_invite === true;
  const callerRedirectTo = asString(payload.invite_redirect_to);
  const targetSurface = resolveCallbackSurface(accessScopeType);
  const inviteRedirectTo = sendInviteEmail ? inviteRedirectUrl(accessScopeType, callerRedirectTo) : "";

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json(400, { ok: false, error: { code: "invalid_email" } }, cors);
  }
  if (!fullName) {
    return json(400, { ok: false, error: { code: "full_name_required" } }, cors);
  }
  if (!roleKey) {
    return json(400, { ok: false, error: { code: "role_key_required" } }, cors);
  }
  if (!targetSurface) {
    return unavailable(json);
  }
  if (sendInviteEmail && !inviteRedirectTo) {
    return json(503, { ok: false, error: { code: "invite_configuration_unavailable" } }, cors);
  }

  let userClient;
  let serviceClient;
  try {
    userClient = createUserClient(token);
    serviceClient = createServiceClient();
  } catch {
    return json(500, { ok: false, error: { code: "server_misconfigured" } }, cors);
  }

  const { data: guardData, error: guardError } = await userClient.rpc(
    "tenant_user_invite_assert_operator_v1",
    { p_organization_id: organizationId },
  );
  if (guardError) {
    return json(403, { ok: false, error: { code: "tenant_user_invite_forbidden" } }, cors);
  }

  const guard = guardData && typeof guardData === "object" ? guardData as JsonRecord : {};
  const resolvedOrgId = asString(guard.organization_id);
  const organizationName = asString(guard.organization_name);
  const actorUserId = asString(guard.actor_user_id);
  if (!resolvedOrgId || !actorUserId) {
    return json(403, { ok: false, error: { code: "operator_context_required" } }, cors);
  }

  const { error: domainError } = await serviceClient.rpc("assert_organization_email_allowed_v1", {
    p_organization_id: resolvedOrgId,
    p_email: email,
    p_access_scope_type: accessScopeType,
  });
  if (domainError) {
    const code = domainError.message === "organization_sign_in:email_domain_not_allowed"
      ? "email_domain_not_allowed"
      : "tenant_user_invite_preflight_failed";
    return json(400, { ok: false, error: { code } }, cors);
  }

  const inviteArgsBase: JsonRecord = {
    actor_user_id: actorUserId,
    organization_id: resolvedOrgId,
    email,
    full_name: fullName,
    role_key: roleKey,
    user_type: asString(payload.user_type) || undefined,
    access_scope_type: accessScopeType,
    access_scope_id: accessScopeId,
    send_invite_email_requested: sendInviteEmail,
    invite_redirect_to: inviteRedirectTo || null,
    metadata: payload.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
      ? payload.metadata
      : {},
  };

  const idempotencyKey = asString(payload.idempotency_key) || crypto.randomUUID();
  const requestedUserType = asString(payload.user_type) || roleKey;
  const requiresSeat = accessScopeType === "tenant";
  const entitlementKey = ["driver", "fieldops_money_driver"].includes(requestedUserType)
    ? "drivers.active"
    : "users.active";
  const { data: reserveData, error: reserveError } = await serviceClient.rpc("tenant_user_invite_reserve_v1", {
    p_args: {
      actor_user_id: actorUserId,
      organization_id: resolvedOrgId,
      email,
      send_invite_email: sendInviteEmail,
      idempotency_key: idempotencyKey,
      requires_seat: requiresSeat,
      entitlement_key: entitlementKey,
      access_scope_type: accessScopeType,
    },
  });
  const reserve = reserveData && typeof reserveData === "object" ? reserveData as JsonRecord : {};
  if (reserveError || reserve.ok !== true) {
    if (reserve.code === "rate_limited") {
      return json(429, { ok: false, error: { code: "rate_limited", message: "Too many invitations in the last hour. Try again later." } }, cors);
    }
    if (reserve.code === "invite_email_required") {
      return json(403, { ok: false, error: { code: "invite_email_required", message: "An invitation email is required for a new member." } }, cors);
    }
    if (reserve.code === "seat_limit_reached") {
      return json(409, { ok: false, error: { code: "seat_limit_reached" } }, cors);
    }
    return unavailable(json);
  }
  const reservationId = asString(reserve.reservation_id);
  const appliedInvite: AppliedInviteResult = {};
  const rollbackAfterFailure = async (
    releaseCode: string,
    authUser?: AuthUserResult,
  ): Promise<boolean> => {
    let databaseRollbackOk = true;
    try {
      const { data, error } = await serviceClient.rpc("tenant_user_invite_rollback_v1", {
        p_args: {
          reservation_id: reservationId || null,
          organization_id: resolvedOrgId,
          email,
          auth_user_id: authUser?.authUserId || null,
          assignment_id: asString(appliedInvite?.rbac_user_role_assignment_id) || null,
          created_user: appliedInvite?.created_user === true,
          created_assignment: appliedInvite?.created_assignment === true,
          release_code: releaseCode,
        },
      });
      const result = data && typeof data === "object" ? data as JsonRecord : {};
      databaseRollbackOk = !error && result.ok === true &&
        result.ownership_attested === true &&
        (!reservationId || result.status === "released");
    } catch {
      databaseRollbackOk = false;
    }
    // A sent invitation must remain usable for support recovery. Auth deletion is
    // allowed only after the database confirms ownership-attested compensation.
    if (!databaseRollbackOk) return false;
    return authUser ? await deleteOwnedAuthUser(serviceClient, authUser) : true;
  };
  const refusalAfterRollback = async (
    releaseCode: string,
    authUser?: AuthUserResult,
    status = 400,
  ): Promise<Response> => {
    const rolledBack = await rollbackAfterFailure(releaseCode, authUser);
    return json(rolledBack ? status : 500, {
      ok: false,
      error: { code: rolledBack ? "tenant_user_invite_unavailable" : "tenant_user_invite_rollback_failed" },
    }, cors);
  };
  if (reserve.status === "finalized" && reserve.result && typeof reserve.result === "object") {
    const finalized = reserve.result as JsonRecord;
    return json(200, {
      ok: true,
      invite_email_sent: finalized.invite_email_sent === true,
      result: finalized.result && typeof finalized.result === "object" ? finalized.result as JsonRecord : finalized,
    }, cors);
  }
  if (reserve.idempotent === true && reserve.status === "reserved") {
    return json(409, { ok: false, error: { code: "invite_in_progress" } }, cors);
  }

  const { data: preflightData, error: preflightError } = await serviceClient.rpc(
    "tenant_user_invite_apply_v1",
    { p_args: { ...inviteArgsBase, preflight_only: true } },
  );
  if (preflightError) {
    return await refusalAfterRollback("preflight_failure");
  }
  const preflight = preflightData && typeof preflightData === "object" ? preflightData as JsonRecord : {};
  if (preflight.ok !== true) {
    return await refusalAfterRollback("preflight_failure");
  }
  const existingUserId = asString(preflight.existing_user_id);
  const existingAccessScopeType = asString(preflight.existing_access_scope_type).toLowerCase();
  const effectiveAccessScopeType = existingUserId && existingAccessScopeType
    ? existingAccessScopeType
    : accessScopeType;
  const effectiveInviteRedirectTo = sendInviteEmail
    ? inviteRedirectUrl(effectiveAccessScopeType, callerRedirectTo)
    : "";
  if (sendInviteEmail && !effectiveInviteRedirectTo) {
    const rolledBack = await rollbackAfterFailure("configuration_failure");
    if (!rolledBack) {
      return json(500, { ok: false, error: { code: "tenant_user_invite_rollback_failed" } }, cors);
    }
    return json(503, { ok: false, error: { code: "invite_configuration_unavailable" } }, cors);
  }

  let authUser;
  if (existingUserId) {
    if (sendInviteEmail && resendExistingInvite) {
      const { error: resendAssertError } = await serviceClient.rpc(
        "tenant_user_invite_resend_assert_v1",
        {
          p_args: {
            actor_user_id: actorUserId,
            organization_id: resolvedOrgId,
            target_user_id: existingUserId,
            email,
            role_key: roleKey,
          },
        },
      );
      if (resendAssertError) {
        return await refusalAfterRollback("resend_assert_failure");
      }
      try {
        authUser = await resendHostedInviteEmail(serviceClient, {
          email,
          fullName,
          organizationName,
          roleKey,
          inviteRedirectTo: effectiveInviteRedirectTo || null,
          existingUserId,
        });
      } catch {
        return await refusalAfterRollback("auth_failure");
      }
    } else {
      authUser = { authUserId: existingUserId, inviteEmailSent: false, ownedByRequest: false };
    }
  } else {
    try {
      authUser = await ensureAuthUser(serviceClient, {
        email,
        fullName,
        organizationName,
        roleKey,
        inviteRedirectTo: effectiveInviteRedirectTo || null,
        sendInviteEmail,
      });
    } catch {
      return await refusalAfterRollback("auth_failure");
    }
  }

  const { data: applyData, error: applyError } = await serviceClient.rpc(
    "tenant_user_invite_apply_v1",
    {
      p_args: {
        ...inviteArgsBase,
        invite_redirect_to: effectiveInviteRedirectTo || null,
        auth_user_id: authUser.authUserId,
        invite_email_sent: authUser.inviteEmailSent,
      },
    },
  );

  const result = applyData && typeof applyData === "object" ? applyData as AppliedInviteResult : {};
  Object.assign(appliedInvite, result);
  if (applyError || result.ok !== true) {
    return await refusalAfterRollback("apply_failure", authUser);
  }

  if (reservationId) {
    let finalized = false;
    try {
      const { data, error } = await serviceClient.rpc("tenant_user_invite_seat_finalize_v1", {
        p_args: { reservation_id: reservationId, auth_user_id: authUser.authUserId, result: {
          ok: true,
          invite_email_sent: authUser.inviteEmailSent,
          result,
        } },
      });
      const finalizeResult = data && typeof data === "object" ? data as JsonRecord : {};
      finalized = !error && finalizeResult.ok === true && finalizeResult.status === "finalized";
    } catch {
      finalized = false;
    }
    if (!finalized) {
      const rolledBack = await rollbackAfterFailure("finalize_failure", authUser);
      return json(500, {
        ok: false,
        error: { code: rolledBack ? "tenant_user_invite_finalize_failed" : "tenant_user_invite_rollback_failed" },
      }, cors);
    }
  }

  return json(200, {
    ok: true,
    invite_email_sent: authUser.inviteEmailSent,
    result,
  }, cors);
}));
