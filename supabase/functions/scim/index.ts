import { createClient } from "npm:@supabase/supabase-js@2.119.0";

type Json = Record<string, unknown>;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? Deno.env.get("EDGE_SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("EDGE_SUPABASE_SERVICE_ROLE_KEY") ?? "";
const client = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const SCIM_TYPE = "application/scim+json";
const headers = { "content-type": SCIM_TYPE, "cache-control": "no-store" };
const json = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers });
const empty = (status: number) => new Response(null, { status, headers });
const error = (status: number, detail: string, scimType = "invalidValue") => json(status, {
  schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: String(status), scimType, detail,
});
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const uuid = (value: unknown) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text(value));

export const sha256Hex = async (value: string): Promise<string> => {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
export const newBearerToken = (): string => `scim_${[...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
const bearer = (request: Request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
const parseJson = async (request: Request): Promise<Json | null> => {
  try { const value = await request.json(); return value && typeof value === "object" && !Array.isArray(value) ? value as Json : null; } catch { return null; }
};

const auth = async (request: Request) => {
  const raw = bearer(request);
  if (!raw || raw.length < 20) return null;
  const digest = await sha256Hex(raw);
  const { data, error: rpcError } = await client.rpc("enterprise_scim_authenticate_token_v1", { p_token_digest: digest });
  if (rpcError || !Array.isArray(data) || !data[0]?.organization_id) return null;
  return { organizationId: text(data[0].organization_id), tokenId: text(data[0].token_id), raw };
};
const requestDigest = async (request: Request, body: unknown) => sha256Hex(`${request.method}\n${new URL(request.url).pathname}\n${JSON.stringify(body ?? {})}`);
const idempotency = (request: Request) => text(request.headers.get("idempotency-key"));

const scimUser = (row: Json) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], id: row.id, externalId: row.external_id,
  userName: row.email, displayName: row.full_name, active: row.active,
  emails: [{ value: row.email, type: "work", primary: true }],
  meta: { resourceType: "User", created: row.created_at, lastModified: row.updated_at },
});
const scimGroup = (row: Json, members: Json[] = []) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], id: row.id, externalId: row.external_id,
  displayName: row.display_name, active: row.active, "urn:masarx:scim:role": { key: row.role_key },
  members: members.map((member) => ({ value: member.id, display: member.email, $ref: `/scim/v2.0/Users/${member.id}` })),
  meta: { resourceType: "Group", created: row.created_at, lastModified: row.updated_at },
});
const listResponse = (resources: Json[], startIndex = 1, totalResults = resources.length) => ({
  schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"], totalResults,
  startIndex, itemsPerPage: resources.length, Resources: resources,
});
const parseStart = (url: URL) => Math.max(1, Number(url.searchParams.get("startIndex") ?? 1) || 1);
const parseCount = (url: URL) => Math.min(100, Math.max(1, Number(url.searchParams.get("count") ?? 100) || 100));

const mutationFailure = (dbError: { code?: string; message?: string }) => {
  if (dbError.code === "23505") return error(409, "Idempotency-Key was already used for a different request or a SCIM resource already exists", "uniqueness");
  if (dbError.code === "42501") return error(403, "SCIM mutation is outside the tenant boundary", "insufficientResources");
  if (dbError.code === "22023") return error(400, dbError.message || "Invalid SCIM mutation", "invalidValue");
  return error(500, "SCIM mutation failed");
};

/** All projection, RBAC, audit, and idempotency writes are one database transaction. */
const mutate = async (
  authn: { organizationId: string; tokenId: string }, key: string, digest: string,
  operation: string, resourceId: string | null, payload: Json,
) => {
  const { data, error: dbError } = await client.rpc("enterprise_scim_mutate_v1", {
    p_organization_id: authn.organizationId, p_token_id: authn.tokenId || null,
    p_idempotency_key: key, p_request_digest: digest, p_operation: operation,
    p_resource_id: resourceId, p_payload: payload,
  });
  if (dbError) return mutationFailure(dbError);
  if (!data || typeof data !== "object" || typeof (data as Json).status !== "number") return error(500, "SCIM mutation returned an invalid result");
  const result = data as Json;
  return Number(result.status) === 204 ? empty(204) : json(Number(result.status), (result.body ?? {}) as Json);
};

async function handleUser(request: Request, authn: { organizationId: string; tokenId: string }, id: string | null) {
  const org = authn.organizationId;
  if (request.method === "GET") {
    const url = new URL(request.url); const start = parseStart(url); const count = parseCount(url);
    let query = client.from("enterprise_scim_users").select("id,external_id,active,created_at,updated_at,user:users!inner(email,full_name)", { count: "exact" }).eq("organization_id", org).order("created_at", { ascending: true }).range(start - 1, start + count - 2);
    const filter = text(url.searchParams.get("filter")); const match = /^userName\s+eq\s+"([^"]+)"$/i.exec(filter);
    if (match) query = query.eq("user.email", match[1].toLowerCase());
    if (id) query = query.eq("id", id);
    const { data, error: dbError, count: totalCount } = await query;
    if (dbError) return error(500, "SCIM user lookup failed");
    const resources = (data ?? []).map((r: Json) => scimUser({ ...r, ...(r.user as Json) }));
    return id ? (resources[0] ? json(200, resources[0]) : error(404, "User not found", "invalidPath")) : json(200, listResponse(resources, start, totalCount ?? resources.length));
  }
  const key = idempotency(request); if (!key) return error(400, "Idempotency-Key is required for SCIM mutations");
  const body = request.method === "DELETE" ? {} : await parseJson(request); if (!body) return error(400, "Request body must be a JSON object");
  const digest = await requestDigest(request, body);
  if (request.method === "POST" && !id) {
    const email = text(body.userName || (body.emails as Json[] | undefined)?.[0]?.value).toLowerCase(); const externalId = text(body.externalId);
    if (!email || !externalId || !email.includes("@")) return error(400, "userName and externalId are required");
    const found = await client.from("users").select("id,email,full_name,organization_id").eq("organization_id", org).eq("email", email).maybeSingle();
    if (found.error) return error(500, "Unable to look up the SCIM user");
    let user = found.data;
    if (!user) {
      const generated = newBearerToken();
      const created = await client.auth.admin.createUser({ email, password: generated, email_confirm: true, user_metadata: { scim_provisioned: true, organization_id: org } });
      if (created.error || !created.data.user) {
        const retry = await client.from("users").select("id,email,full_name,organization_id").eq("organization_id", org).eq("email", email).maybeSingle();
        if (retry.error || !retry.data) return error(409, "Unable to provision user", "uniqueness");
        user = retry.data;
      } else {
        user = { id: created.data.user.id, email, full_name: text(body.displayName) || email, organization_id: org };
      }
    }
    return mutate(authn, key, digest, "user.create", null, {
      user_id: user.id, email: user.email, full_name: text(body.displayName) || user.full_name || user.email,
      external_id: externalId, active: body.active !== false, reason: "user_provisioned",
    });
  }
  if (!id) return error(405, "Method is not supported for this collection");
  const mapped = await client.from("enterprise_scim_users").select("id").eq("organization_id", org).eq("id", id).maybeSingle();
  if (mapped.error) return error(500, "SCIM user lookup failed");
  if (!mapped.data) return error(404, "User not found", "invalidPath");
  if (request.method === "DELETE") return mutate(authn, key, digest, "user.delete", id, { reason: "user_deleted" });
  if (request.method !== "PUT" && request.method !== "PATCH") return error(405, "Only PUT, PATCH or DELETE is supported for a user");
  const patchActive = request.method === "PATCH" && Array.isArray(body.Operations)
    ? (body.Operations as Json[]).find((op) => text(op.path).toLowerCase() === "active")?.value : undefined;
  const active = request.method === "PATCH" ? patchActive !== false : body.active !== false;
  return mutate(authn, key, digest, "user.update", id, { active, display_name: text(body.displayName), reason: active ? "user_reactivated" : "user_deprovisioned" });
}

async function handleGroup(request: Request, authn: { organizationId: string; tokenId: string }, id: string | null) {
  const org = authn.organizationId;
  if (request.method === "GET") {
    const url = new URL(request.url); const start = parseStart(url); const count = parseCount(url);
    let query = client.from("enterprise_scim_groups").select("id,external_id,display_name,active,created_at,updated_at,role:rbac_roles!inner(key)", { count: "exact" }).eq("organization_id", org).order("created_at", { ascending: true }).range(start - 1, start + count - 2);
    if (id) query = query.eq("id", id); const { data, error: dbError } = await query; if (dbError) return error(500, "SCIM group lookup failed");
    const resources: Json[] = [];
    for (const row of (data ?? []) as Json[]) {
      const members = await client.from("enterprise_scim_group_members").select("user:users!inner(id,email)").eq("organization_id", org).eq("group_id", row.id);
      if (members.error) return error(500, "SCIM group member lookup failed");
      resources.push(scimGroup({ ...row, role_key: (row.role as Json)?.key }, (members.data ?? []).map((m: Json) => m.user as Json)));
    }
    return id ? (resources[0] ? json(200, resources[0]) : error(404, "Group not found", "invalidPath")) : json(200, listResponse(resources, start, count ?? resources.length));
  }
  const key = idempotency(request); if (!key) return error(400, "Idempotency-Key is required for SCIM mutations");
  const body = request.method === "DELETE" ? {} : await parseJson(request); if (!body) return error(400, "Request body must be a JSON object");
  const digest = await requestDigest(request, body);
  if (request.method === "POST" && !id) {
    const externalId = text(body.externalId); const displayName = text(body.displayName);
    const roleKey = text((body["urn:masarx:scim:role"] as Json | undefined)?.key || body.roleKey).toLowerCase();
    if (!externalId || !displayName || !roleKey) return error(400, "externalId, displayName and roleKey are required");
    const members = (Array.isArray(body.members) ? body.members : []).filter((member): member is Json => !!member && typeof member === "object" && uuid((member as Json).value));
    return mutate(authn, key, digest, "group.create", null, { external_id: externalId, display_name: displayName, role_key: roleKey, active: body.active !== false, members, reason: "group_provisioned" });
  }
  if (!id || (request.method !== "PATCH" && request.method !== "DELETE")) return error(405, "Only PATCH or DELETE is supported for a group");
  const group = await client.from("enterprise_scim_groups").select("id").eq("organization_id", org).eq("id", id).maybeSingle();
  if (group.error) return error(500, "SCIM group lookup failed");
  if (!group.data) return error(404, "Group not found", "invalidPath");
  return mutate(authn, key, digest, request.method === "DELETE" ? "group.delete" : "group.update", id, {
    operations: Array.isArray(body.Operations) ? body.Operations : [], reason: request.method === "DELETE" ? "group_deleted" : "group_membership_changed",
  });
}

export async function handleRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  const url = new URL(request.url); const path = url.pathname.replace(/^.*\/scim\/v2\.0\/?/, "");
  if (path === "ServiceProviderConfig") return json(200, { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"], patch: { supported: true }, bulk: { supported: false }, filter: { supported: true, maxResults: 100 }, changePassword: { supported: false }, sort: { supported: true }, etag: { supported: false }, authenticationSchemes: [{ type: "oauthbearertoken", name: "SCIM bearer token", description: "Rotatable tenant-scoped bearer token" }] });
  const authn = await auth(request); if (!authn) return error(401, "A valid SCIM bearer token is required", "invalidToken");
  if (path === "Tokens" && request.method === "POST") {
    const raw = newBearerToken(); const digest = await sha256Hex(raw); const prefix = raw.slice(0, 13); const current = await sha256Hex(authn.raw);
    const rotated = await client.rpc("enterprise_scim_rotate_token_v1", { p_current_digest: current, p_next_digest: digest, p_next_prefix: prefix });
    if (rotated.error || !Array.isArray(rotated.data) || !rotated.data[0]) return error(401, "Token rotation failed", "invalidToken");
    const audited = await client.from("enterprise_scim_audit").insert({ organization_id: authn.organizationId, token_id: authn.tokenId || null, operation: "token.rotate", resource_type: "Token", resource_id: text(rotated.data[0].token_id), request_digest: digest, metadata: { source: "scim", reason: "token_rotated" } });
    if (audited.error) return error(500, "Token rotation audit failed");
    return json(201, { schemas: ["urn:masarx:scim:Token"], token: raw, tokenPrefix: prefix, expiresAt: null });
  }
  const match = /^(Users|Groups)(?:\/([^/]+))?$/.exec(path); if (!match) return error(404, "SCIM resource not found", "invalidPath");
  return match[1] === "Users" ? handleUser(request, authn, match[2] ?? null) : handleGroup(request, authn, match[2] ?? null);
}

Deno.serve(handleRequest);
