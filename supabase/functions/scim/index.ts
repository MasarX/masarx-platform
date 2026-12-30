import { createClient } from "npm:@supabase/supabase-js@2.119.0";

type Json = Record<string, unknown>;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? Deno.env.get("EDGE_SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("EDGE_SUPABASE_SERVICE_ROLE_KEY") ?? "";
const client = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const SCIM_TYPE = "application/scim+json";
const headers = { "content-type": SCIM_TYPE, "cache-control": "no-store" };
const json = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers });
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

async function existingIdempotency(org: string, key: string, digest: string) {
  if (!key) return null;
  const { data, error: dbError } = await client.from("enterprise_scim_idempotency").select("request_digest,response_status,response_body").eq("organization_id", org).eq("idempotency_key", key).maybeSingle();
  if (dbError) throw dbError;
  if (!data) return null;
  if (data.request_digest !== digest) return error(409, "Idempotency-Key was already used for a different request", "uniqueness");
  return json(data.response_status, data.response_body as Json);
}
async function rememberIdempotency(org: string, key: string, digest: string, response: Response) {
  if (!key) return;
  const body = response.status === 204 ? {} : await response.clone().json() as Json;
  await client.from("enterprise_scim_idempotency").upsert({ organization_id: org, idempotency_key: key, request_digest: digest, response_status: response.status, response_body: body }, { onConflict: "organization_id,idempotency_key" });
}
async function audited(org: string, tokenId: string, operation: string, resourceType: string, resourceId: string | null, key: string, digest: string) {
  await client.from("enterprise_scim_audit").insert({ organization_id: org, token_id: tokenId || null, operation, resource_type: resourceType, resource_id: resourceId, idempotency_key: key || null, request_digest: digest });
}

async function handleUser(request: Request, authn: { organizationId: string; tokenId: string }, id: string | null) {
  const org = authn.organizationId;
  if (request.method === "GET") {
    const url = new URL(request.url); const start = parseStart(url); const count = parseCount(url);
    let query = client.from("enterprise_scim_users").select("id,external_id,active,created_at,updated_at,user:users!inner(email,full_name)", { count: "exact" }).eq("organization_id", org).order("created_at", { ascending: true }).range(start - 1, start + count - 2);
    const filter = text(url.searchParams.get("filter")); const match = /^userName\s+eq\s+"([^"]+)"$/i.exec(filter);
    if (match) query = query.eq("user.email", match[1].toLowerCase());
    if (id) query = query.eq("id", id);
    const { data, error: dbError, count } = await query;
    if (dbError) return error(500, "SCIM user lookup failed");
    const resources = (data ?? []).map((r: Json) => scimUser({ ...r, ...r.user }));
    return id ? (resources[0] ? json(200, resources[0]) : error(404, "User not found", "invalidPath")) : json(200, listResponse(resources, start, count ?? resources.length));
  }
  const key = idempotency(request); if (!key) return error(400, "Idempotency-Key is required for SCIM mutations");
  const body = request.method === "DELETE" ? {} : await parseJson(request); if (!body) return error(400, "Request body must be a JSON object");
  const digest = await requestDigest(request, body); const replay = await existingIdempotency(org, key, digest); if (replay) return replay;
  if (request.method === "POST" && !id) {
    const email = text(body.userName || (body.emails as Json[] | undefined)?.[0]?.value).toLowerCase(); const externalId = text(body.externalId);
    if (!email || !externalId || !email.includes("@")) return error(400, "userName and externalId are required");
    const { data: found } = await client.from("users").select("id,email,full_name,organization_id").eq("organization_id", org).eq("email", email).maybeSingle();
    let user = found;
    if (!user) {
      const generated = newBearerToken();
      const created = await client.auth.admin.createUser({ email, password: generated, email_confirm: true, user_metadata: { scim_provisioned: true, organization_id: org } });
      if (created.error || !created.data.user) return error(409, "Unable to provision user", "uniqueness");
      const inserted = await client.from("users").insert({ id: created.data.user.id, organization_id: org, email, full_name: text(body.displayName) || email, user_type: "scim_user", status: "active" }).select("id,email,full_name,organization_id").single();
      if (inserted.error) return error(409, "Unable to provision user", "uniqueness");
      user = inserted.data;
    }
    const mapped = await client.from("enterprise_scim_users").insert({ organization_id: org, user_id: user.id, external_id: externalId, active: body.active !== false }).select("id,external_id,active,created_at,updated_at").single();
    if (mapped.error) return error(409, "SCIM externalId is already assigned", "uniqueness");
    const response = json(201, scimUser({ ...mapped.data, ...user })); await rememberIdempotency(org, key, digest, response); await audited(org, authn.tokenId, "user.create", "User", mapped.data.id, key, digest); return response;
  }
  if (!id) return error(405, "Method is not supported for this collection");
  const { data: mapped } = await client.from("enterprise_scim_users").select("id,user_id,external_id,active").eq("organization_id", org).eq("id", id).maybeSingle(); if (!mapped) return error(404, "User not found", "invalidPath");
  if (request.method === "DELETE") {
    await client.from("enterprise_scim_users").update({ active: false }).eq("organization_id", org).eq("id", id);
    await client.from("users").update({ status: "suspended" }).eq("organization_id", org).eq("id", mapped.user_id);
    const response = new Response(null, { status: 204, headers }); await audited(org, authn.tokenId, "user.delete", "User", id, key, digest); return response;
  }
  if (request.method !== "PUT" && request.method !== "PATCH") return error(405, "Only PUT, PATCH or DELETE is supported for a user");
  const patchActive = request.method === "PATCH" ? (Array.isArray(body.Operations) ? (body.Operations as Json[]).find((op) => text(op.path).toLowerCase() === "active")?.value : undefined) : undefined;
  const active = request.method === "PATCH" ? patchActive !== false : body.active !== false; const displayName = text(body.displayName);
  await client.from("enterprise_scim_users").update({ active }).eq("organization_id", org).eq("id", id);
  await client.from("users").update({ status: active ? "active" : "suspended", ...(displayName ? { full_name: displayName } : {}) }).eq("organization_id", org).eq("id", mapped.user_id);
  const { data: current } = await client.from("enterprise_scim_users").select("id,external_id,active,created_at,updated_at,user:users!inner(email,full_name)").eq("organization_id", org).eq("id", id).single();
  const response = json(200, scimUser({ ...current, ...current?.user })); await rememberIdempotency(org, key, digest, response); await audited(org, authn.tokenId, "user.update", "User", id, key, digest); return response;
}

async function handleGroup(request: Request, authn: { organizationId: string; tokenId: string }, id: string | null) {
  const org = authn.organizationId;
  if (request.method === "GET") {
    const url = new URL(request.url); const start = parseStart(url); const count = parseCount(url);
    let query = client.from("enterprise_scim_groups").select("id,external_id,display_name,active,created_at,updated_at,role:rbac_roles!inner(key)", { count: "exact" }).eq("organization_id", org).order("created_at", { ascending: true }).range(start - 1, start + count - 2);
    if (id) query = query.eq("id", id); const { data, error: dbError } = await query; if (dbError) return error(500, "SCIM group lookup failed");
    const resources: Json[] = []; for (const row of (data ?? []) as Json[]) { const { data: members } = await client.from("enterprise_scim_group_members").select("user:users!inner(id,email)").eq("organization_id", org).eq("group_id", row.id); resources.push(scimGroup({ ...row, role_key: (row.role as Json)?.key }, (members ?? []).map((m: Json) => m.user as Json))); }
    return id ? (resources[0] ? json(200, resources[0]) : error(404, "Group not found", "invalidPath")) : json(200, listResponse(resources, start));
  }
  const key = idempotency(request); if (!key) return error(400, "Idempotency-Key is required for SCIM mutations"); const body = request.method === "DELETE" ? {} : await parseJson(request); if (!body) return error(400, "Request body must be a JSON object"); const digest = await requestDigest(request, body); const replay = await existingIdempotency(org, key, digest); if (replay) return replay;
  if (request.method === "POST" && !id) {
    const externalId = text(body.externalId); const displayName = text(body.displayName); const roleKey = text((body["urn:masarx:scim:role"] as Json | undefined)?.key || body.roleKey).toLowerCase(); if (!externalId || !displayName || !roleKey) return error(400, "externalId, displayName and roleKey are required");
    const { data: role } = await client.from("rbac_roles").select("id,key").eq("organization_id", org).eq("key", roleKey).eq("is_active", true).maybeSingle(); if (!role) return error(422, "roleKey is not an active tenant role", "invalidValue");
    const inserted = await client.from("enterprise_scim_groups").insert({ organization_id: org, external_id: externalId, display_name: displayName, role_id: role.id, active: body.active !== false }).select("id,external_id,display_name,active,created_at,updated_at").single(); if (inserted.error) return error(409, "SCIM externalId is already assigned", "uniqueness");
    for (const member of (Array.isArray(body.members) ? body.members : []) as Json[]) { const userId = text(member?.value); if (!uuid(userId)) continue; await client.from("enterprise_scim_group_members").upsert({ organization_id: org, group_id: inserted.data.id, user_id: userId }); const { data: assignment } = await client.from("rbac_user_role_assignments").select("id").eq("organization_id", org).eq("user_id", userId).eq("role_id", role.id).is("revoked_at", null).maybeSingle(); if (!assignment) await client.from("rbac_user_role_assignments").insert({ organization_id: org, user_id: userId, role_id: role.id }); }
    const response = json(201, scimGroup({ ...inserted.data, role_key: role.key })); await rememberIdempotency(org, key, digest, response); await audited(org, authn.tokenId, "group.create", "Group", inserted.data.id, key, digest); return response;
  }
  if (!id || (request.method !== "PATCH" && request.method !== "DELETE")) return error(405, "Only PATCH or DELETE is supported for a group");
  const { data: group } = await client.from("enterprise_scim_groups").select("id,role_id,active").eq("organization_id", org).eq("id", id).maybeSingle(); if (!group) return error(404, "Group not found", "invalidPath");
  if (request.method === "DELETE") {
    const { data: members } = await client.from("enterprise_scim_group_members").select("user_id").eq("organization_id", org).eq("group_id", id);
    await client.from("enterprise_scim_groups").update({ active: false }).eq("organization_id", org).eq("id", id);
    await client.from("enterprise_scim_group_members").delete().eq("organization_id", org).eq("group_id", id);
    for (const member of (members ?? []) as Json[]) {
      const { count } = await client.from("enterprise_scim_group_members").select("group_id", { count: "exact", head: true }).eq("organization_id", org).eq("user_id", member.user_id);
      if (!count) await client.from("rbac_user_role_assignments").update({ revoked_at: new Date().toISOString() }).eq("organization_id", org).eq("user_id", member.user_id).eq("role_id", group.role_id).is("revoked_at", null);
    }
    const response = new Response(null, { status: 204, headers }); await rememberIdempotency(org, key, digest, response); await audited(org, authn.tokenId, "group.delete", "Group", id, key, digest); return response;
  }
  const operations = Array.isArray(body.Operations) ? body.Operations as Json[] : []; for (const operation of operations) {
    const op = text(operation.op).toLowerCase(); const path = text(operation.path).toLowerCase(); const value = operation.value;
    if (path === "active" || path === "") { if (typeof value === "boolean" && (op === "replace" || op === "add")) await client.from("enterprise_scim_groups").update({ active: value }).eq("organization_id", org).eq("id", id); }
    if ((path === "members" || (path === "" && value && typeof value === "object" && Array.isArray((value as Json).members))) && (op === "add" || op === "remove")) {
      const memberValue = path === "" ? (value as Json).members : value;
      const values = (Array.isArray(memberValue) ? memberValue : [memberValue]).filter((v): v is Json => !!v && typeof v === "object") as Json[];
      for (const member of values) { const userId = text(member.value); if (!uuid(userId)) continue; if (op === "add") { await client.from("enterprise_scim_group_members").upsert({ organization_id: org, group_id: id, user_id: userId }); const { data: assignment } = await client.from("rbac_user_role_assignments").select("id").eq("organization_id", org).eq("user_id", userId).eq("role_id", group.role_id).is("revoked_at", null).maybeSingle(); if (!assignment) await client.from("rbac_user_role_assignments").insert({ organization_id: org, user_id: userId, role_id: group.role_id }); } else { await client.from("enterprise_scim_group_members").delete().eq("organization_id", org).eq("group_id", id).eq("user_id", userId); const { count } = await client.from("enterprise_scim_group_members").select("user_id", { count: "exact", head: true }).eq("organization_id", org).eq("user_id", userId); if (!count) await client.from("rbac_user_role_assignments").update({ revoked_at: new Date().toISOString() }).eq("organization_id", org).eq("user_id", userId).eq("role_id", group.role_id).is("revoked_at", null); } }
    }
  }
  const response = json(200, { ...(await (async () => { const { data: row } = await client.from("enterprise_scim_groups").select("id,external_id,display_name,active,created_at,updated_at,role:rbac_roles!inner(key)").eq("organization_id", org).eq("id", id).single(); const { data: members } = await client.from("enterprise_scim_group_members").select("user:users!inner(id,email)").eq("organization_id", org).eq("group_id", id); return scimGroup({ ...row, role_key: (row?.role as Json)?.key }, (members ?? []).map((m: Json) => m.user as Json)); })()) }); await rememberIdempotency(org, key, digest, response); await audited(org, authn.tokenId, "group.update", "Group", id, key, digest); return response;
}

export async function handleRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  const url = new URL(request.url); const path = url.pathname.replace(/^.*\/scim\/v2\.0\/?/, "");
  if (path === "ServiceProviderConfig") return json(200, { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"], patch: { supported: true }, bulk: { supported: false }, filter: { supported: true, maxResults: 100 }, changePassword: { supported: false }, sort: { supported: true }, etag: { supported: false }, authenticationSchemes: [{ type: "oauthbearertoken", name: "SCIM bearer token", description: "Rotatable tenant-scoped bearer token" }] });
  const authn = await auth(request); if (!authn) return error(401, "A valid SCIM bearer token is required", "invalidToken");
  if (path === "Tokens" && request.method === "POST") {
    const raw = newBearerToken(); const digest = await sha256Hex(raw); const prefix = raw.slice(0, 13); const current = await sha256Hex(authn.raw); const { data } = await client.rpc("enterprise_scim_rotate_token_v1", { p_current_digest: current, p_next_digest: digest, p_next_prefix: prefix }); if (!Array.isArray(data) || !data[0]) return error(401, "Token rotation failed", "invalidToken"); await audited(authn.organizationId, authn.tokenId, "token.rotate", "Token", text(data[0].token_id), "", digest); return json(201, { schemas: ["urn:masarx:scim:Token"], token: raw, tokenPrefix: prefix, expiresAt: null });
  }
  const match = /^(Users|Groups)(?:\/([^/]+))?$/.exec(path); if (!match) return error(404, "SCIM resource not found", "invalidPath");
  return match[1] === "Users" ? handleUser(request, authn, match[2] ?? null) : handleGroup(request, authn, match[2] ?? null);
}

Deno.serve(handleRequest);
