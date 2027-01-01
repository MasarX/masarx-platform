import { normalizeUuid, readEnv, resolveSupabaseUrl, withEdgeResponseContext } from "./_shared/mod.mjs";
import { createClient } from "npm:@supabase/supabase-js@2.119.0";

type Json = Record<string, unknown>;
type Tenant = { p_organization_id: string; p_token_id: string };
const SUPABASE_URL = resolveSupabaseUrl(readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]));
const SERVICE_KEY = readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY",
  readEnv("EDGE_ENVIRONMENT") === "prod" ? [] : ["SUPABASE_SERVICE_ROLE_KEY", "SERVICE_ROLE_KEY"]);
const client = createClient(SUPABASE_URL, SERVICE_KEY, {
  db: { schema: "api" }, auth: { persistSession: false, autoRefreshToken: false },
});
const SCIM_TYPE = "application/scim+json";
const headers = { "content-type": SCIM_TYPE, "cache-control": "no-store" };
const json = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers });
const empty = (status: number) => new Response(null, { status, headers });
const error = (status: number, detail: string, scimType = "invalidValue") => json(status, {
  schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: String(status), scimType, detail,
});
const invalidToken = () => error(401, "A valid SCIM bearer token is required", "invalidToken");
const methodNotAllowed = (...methods: string[]) => {
  const response = error(405, "Method is not supported for this resource");
  response.headers.set("Allow", [...methods, "OPTIONS"].join(", "));
  return response;
};
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

export const sha256Hex = async (value: string): Promise<string> => {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
};
export const newBearerToken = (): string => `scim_${[...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
const bearer = (request: Request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
const parseJson = async (request: Request): Promise<Json | null> => {
  try { const value = await request.json(); return isObject(value) ? value : null; } catch { return null; }
};

const auth = async (request: Request) => {
  const raw = bearer(request);
  if (!raw || raw.length < 20) return null;
  const digest = await sha256Hex(raw);
  const { data, error: rpcError } = await client.rpc("enterprise_scim_authenticate_token_v1", { p_token_digest: digest });
  if (rpcError || !Array.isArray(data) || data.length !== 1) return null;
  const organization = normalizeUuid(data[0]?.organization_id);
  const token = normalizeUuid(data[0]?.token_id);
  if (!organization || !token) return null;
  return { tenant: { p_organization_id: organization, p_token_id: token }, digest };
};
const requestDigest = async (request: Request, body: unknown) => sha256Hex(`${request.method}\n${new URL(request.url).pathname}\n${JSON.stringify(body ?? {})}`);
const idempotency = (request: Request) => text(request.headers.get("idempotency-key"));

function parseMembers(value: unknown) {
  if (!Array.isArray(value)) return null;
  const members = [];
  for (const member of value) {
    if (!isObject(member) || (member.type !== undefined && text(member.type).toLowerCase() !== "user")) return null;
    const id = normalizeUuid(text(member.value));
    if (!id) return null;
    members.push({ value: id });
  }
  return members;
}

type Patch = { op: "add" | "replace"; path: "active"; value: boolean }
  | { op: "add" | "remove"; path: "members"; value: { value: string }[] }
  | { op: "remove"; path: "members" };

// Validate the entire PatchOp before handing any changes to the atomic mutation.
function parsePatch(operations: unknown, resource: "User" | "Group"): Patch[] | null {
  if (!Array.isArray(operations) || !operations.length) return null;
  const patches: Patch[] = [];
  for (const operation of operations) {
    if (!isObject(operation) || Object.keys(operation).some(key => !["op", "path", "value"].includes(key))) return null;
    const op = text(operation.op).toLowerCase();
    let path = text(operation.path).toLowerCase();
    let value = operation.value;
    if (operation.path === undefined) {
      if (op === "remove" || !isObject(value) || Object.keys(value).length !== 1) return null;
      const [attribute] = Object.keys(value);
      path = attribute.toLowerCase();
      value = value[attribute];
    }
    if (path === "active") {
      if ((op !== "add" && op !== "replace") || typeof value !== "boolean") return null;
      patches.push({ op, path, value });
      continue;
    }
    if (resource !== "Group" || (op !== "add" && op !== "remove")) return null;
    const filtered = /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/.exec(path);
    if (filtered) {
      if (op !== "remove" || value !== undefined) return null;
      value = [{ value: filtered[1] }];
    } else if (path !== "members") return null;
    if (op === "remove" && value === undefined) {
      patches.push({ op, path: "members" });
      continue;
    }
    const members = parseMembers(isObject(value) ? [value] : value);
    if (!members?.length) return null;
    patches.push({ op, path: "members", value: members });
  }
  return patches;
}

const scimUser = (row: Json) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], id: row.id, externalId: row.external_id,
  userName: row.email, displayName: row.full_name, active: row.active,
  emails: [{ value: row.email, type: "work", primary: true }],
  meta: { resourceType: "User", created: row.created_at, lastModified: row.updated_at },
});
const scimGroup = (row: Json) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], id: row.id, externalId: row.external_id,
  displayName: row.display_name, active: row.active, "urn:masarx:scim:role": { key: row.role_key },
  members: (row.members as Json[]).map((member) => ({ value: member.id, display: member.email, $ref: `/scim/v2.0/Users/${member.id}` })),
  meta: { resourceType: "Group", created: row.created_at, lastModified: row.updated_at },
});
const listResponse = (resources: Json[], startIndex = 1, totalResults = resources.length) => ({
  schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"], totalResults,
  startIndex, itemsPerPage: resources.length, Resources: resources,
});
const maxResults = 100;

const mutationFailure = (dbError: { code?: string }) => {
  if (dbError.code === "P0002") return error(404, "SCIM resource not found", "invalidPath");
  if (dbError.code === "23505") return error(409, "Idempotency-Key was already used for a different request or a SCIM resource already exists", "uniqueness");
  if (dbError.code === "42501") return error(403, "SCIM mutation is outside the tenant boundary", "insufficientResources");
  if (dbError.code === "22023") return error(400, "Invalid SCIM mutation", "invalidValue");
  return error(500, "SCIM mutation failed");
};

/** All projection, RBAC, audit, and idempotency writes are one database transaction. */
const mutate = async (
  tenant: Tenant, key: string, digest: string,
  operation: string, resourceId: string | null, payload: Json,
) => {
  // The api wrapper translates member mapping IDs in both directions, including replayed receipts.
  const { data, error: dbError } = await client.rpc("enterprise_scim_mutate_v1", {
    ...tenant,
    p_idempotency_key: key, p_request_digest: digest, p_operation: operation,
    p_resource_id: resourceId, p_payload: payload,
  });
  if (dbError) return mutationFailure(dbError);
  if (!data || typeof data !== "object" || typeof (data as Json).status !== "number") return error(500, "SCIM mutation returned an invalid result");
  const result = data as Json;
  return Number(result.status) === 204 ? empty(204) : json(Number(result.status), (result.body ?? {}) as Json);
};

async function readResources(url: URL, tenant: Tenant, id: string | null, resource: "User" | "Group") {
  const filters = [...url.searchParams].filter(([key]) => key.toLowerCase() === "filter").map(([, value]) => value);
  const match = resource === "User" && filters.length === 1
    ? /^userName\s+eq\s+"([^"\\]+)"$/i.exec(text(filters[0])) : null;
  if (filters.length && !match) return error(400, "Unsupported SCIM filter", "invalidFilter");
  const start = id ? 1 : Math.max(1, Number(url.searchParams.get("startIndex") ?? 1));
  const count = id ? 1 : Math.max(0, Number(url.searchParams.get("count") ?? maxResults));
  if (!Number.isInteger(start) || start > 2147483647 || !Number.isSafeInteger(count)) return error(400, "Invalid SCIM page");
  const page = { ...tenant, p_resource_id: id, p_start_index: start, p_count: Math.min(maxResults, count) };
  const { data, error: dbError } = resource === "User"
    ? await client.rpc("enterprise_scim_users_v1", { ...page, p_email: match?.[1].toLowerCase() ?? null })
    : await client.rpc("enterprise_scim_groups_v1", page);
  if (dbError?.code === "42501") return invalidToken();
  if (dbError || !Array.isArray(data?.resources) || !Number.isSafeInteger(data.total_results)) return error(500, "SCIM resource lookup failed");
  const resources = data.resources.map((row: Json) => resource === "User" ? scimUser(row) : scimGroup(row));
  if (id) return resources[0] ? json(200, resources[0]) : error(404, "SCIM resource not found", "invalidPath");
  return json(200, listResponse(resources, start, data.total_results));
}

async function handleUser(request: Request, tenant: Tenant, id: string | null) {
  const key = idempotency(request); if (!key) return error(400, "Idempotency-Key is required for SCIM mutations");
  const body = request.method === "DELETE" ? {} : await parseJson(request); if (!body) return error(400, "Request body must be a JSON object");
  if (body.active !== undefined && typeof body.active !== "boolean") return error(400, "active must be a boolean");
  const digest = await requestDigest(request, body);
  if (!id) {
    const email = text(body.userName || (body.emails as Json[] | undefined)?.[0]?.value).toLowerCase(); const externalId = text(body.externalId);
    if (!email || !externalId || !email.includes("@")) return error(400, "userName and externalId are required");
    const found = await client.rpc("enterprise_scim_preprovisioned_user_v1", { ...tenant, p_email: email });
    if (found.error?.code === "42501") return invalidToken();
    if (found.error) return error(500, "Unable to look up the SCIM user");
    // Auth admin user creation is an external side effect and cannot participate
    // in the RPC transaction. Fail closed before any side effect when the
    // canonical identity has not already been provisioned.
    const user = found.data;
    if (!user) return error(409, "SCIM user must be pre-provisioned before mapping", "uniqueness");
    return mutate(tenant, key, digest, "user.create", null, {
      user_id: user.id, full_name: text(body.displayName) || user.full_name || user.email,
      external_id: externalId, active: body.active !== false, reason: "user_provisioned",
    });
  }
  if (request.method === "DELETE") return mutate(tenant, key, digest, "user.delete", id, { reason: "user_deleted" });
  let active = body.active;
  if (request.method === "PATCH") {
    const patches = parsePatch(body.Operations, "User");
    const last = patches?.at(-1);
    if (last?.path !== "active") return error(400, "Invalid or unsupported User patch");
    // User patches only set active. The last validated assignment determines the final state.
    active = last.value;
  }
  return mutate(tenant, key, digest, "user.update", id, {
    active, display_name: request.method === "PUT" ? text(body.displayName) : undefined,
    reason: active === undefined ? "user_updated" : active ? "user_reactivated" : "user_deprovisioned",
  });
}

async function handleGroup(request: Request, tenant: Tenant, id: string | null) {
  const key = idempotency(request); if (!key) return error(400, "Idempotency-Key is required for SCIM mutations");
  const body = request.method === "DELETE" ? {} : await parseJson(request); if (!body) return error(400, "Request body must be a JSON object");
  const digest = await requestDigest(request, body);
  if (!id) {
    const externalId = text(body.externalId); const displayName = text(body.displayName);
    const roleKey = text((body["urn:masarx:scim:role"] as Json | undefined)?.key || body.roleKey).toLowerCase();
    if (!externalId || !displayName || !roleKey) return error(400, "externalId, displayName and roleKey are required");
    if (body.active !== undefined && typeof body.active !== "boolean") return error(400, "active must be a boolean");
    const members = parseMembers(body.members === undefined ? [] : body.members);
    if (!members) return error(400, "Invalid group members");
    return mutate(tenant, key, digest, "group.create", null, { external_id: externalId, display_name: displayName, role_key: roleKey, active: body.active !== false, members, reason: "group_provisioned" });
  }
  if (request.method === "DELETE") return mutate(tenant, key, digest, "group.delete", id, { reason: "group_deleted" });
  const operations = parsePatch(body.Operations, "Group");
  if (!operations) return error(400, "Invalid or unsupported Group patch");
  return mutate(tenant, key, digest, "group.update", id, { operations, reason: "group_membership_changed" });
}

export async function handleRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
  const path = new URL(request.url).pathname.replace(/^\/(?:functions\/v1\/)?scim\/v2\.0\//, "");
  if (path === "ServiceProviderConfig") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return json(200, { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"], patch: { supported: true }, bulk: { supported: false }, filter: { supported: true, maxResults }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false }, authenticationSchemes: [{ type: "oauthbearertoken", name: "SCIM bearer token", description: "Rotatable tenant-scoped bearer token" }] });
  }
  const authn = await auth(request); if (!authn) return invalidToken();
  if (path === "Tokens") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const raw = newBearerToken(); const digest = await sha256Hex(raw); const prefix = raw.slice(0, 13);
    const rotated = await client.rpc("enterprise_scim_rotate_token_v1", { p_current_digest: authn.digest, p_next_digest: digest, p_next_prefix: prefix });
    if (rotated.error || !Array.isArray(rotated.data) || !rotated.data[0]) return error(401, "Token rotation failed", "invalidToken");
    return json(201, { schemas: ["urn:masarx:scim:Token"], token: raw, tokenPrefix: prefix, expiresAt: null });
  }
  const match = /^(Users|Groups)(?:\/([^/]+))?$/.exec(path); if (!match) return error(404, "SCIM resource not found", "invalidPath");
  const allowed = !match[2] ? ["GET", "POST"] : match[1] === "Users"
    ? ["GET", "PUT", "PATCH", "DELETE"] : ["GET", "PATCH", "DELETE"];
  if (!allowed.includes(request.method)) return methodNotAllowed(...allowed);
  const id = normalizeUuid(match[2]);
  if (match[2] && !id) return error(404, "SCIM resource not found", "invalidPath");
  if (request.method === "GET") return readResources(new URL(request.url), authn.tenant, id, match[1] === "Users" ? "User" : "Group");
  return match[1] === "Users" ? handleUser(request, authn.tenant, id) : handleGroup(request, authn.tenant, id);
}

Deno.serve(withEdgeResponseContext(handleRequest));
