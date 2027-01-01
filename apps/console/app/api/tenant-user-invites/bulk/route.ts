import "server-only";
import { getVerifiedAccessToken, validateTrustedBrowserRequest } from "@masarx/auth";
import { z } from "zod";
import { readInviteBody } from "../../tenant-user-invite/read-invite-body";
import { MAX_BYTES, MAX_ROWS, requiredColumns, scopeColumns } from "../../../resources/users/bulk-invite";

const response = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
const failure = (status: number, code: string, details = {}) =>
  response(status, { ok: false, code, ...details });

const trimmed = z.string().trim();
const singleLine = z.string().min(1).regex(/^[^\p{Cc}]*$/u);
const field = trimmed.pipe(singleLine);
const id = field.pipe(z.guid());
const invite = z.strictObject({
  // Zod continues sibling checks after a length error. Gate the format checks behind a pipe.
  email: trimmed.max(320).pipe(singleLine.regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).toLowerCase()),
  full_name: field.refine((name) => Array.from(name).length <= 200),
  user_type: field,
  role_id: id,
  access_scope_type: z.enum(["tenant", "client", "sender", ""]).optional()
    .transform((scope) => scope || "tenant"),
  access_scope_id: z.union([id, z.literal("")]).nullish().transform((value) => value || null),
}).refine((row) => (row.access_scope_type === "tenant") === (row.access_scope_id === null));
const envelope = z.strictObject({ rows: z.custom<unknown[]>(Array.isArray) });

// Invite fields are single-line. Reject misplaced quotes and oversized rows before
// allocating an unbounded matrix or accidentally shifting role/scope columns.
const columns = new Set([...requiredColumns, ...scopeColumns]);
function csvCells(line: string) {
  const cells: string[] = [];
  const cell = /(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/y;
  while (cells.length < columns.size) {
    const match = cell.exec(line);
    if (!match) break;
    cells.push((match[1]?.replaceAll('""', '"') ?? match[2] ?? "").trim());
    if (!match[3]) return cells;
  }
  throw new Error("invalid_csv");
}

function csvRows(text: string) {
  const rows = [];
  let headers: string[] | undefined;
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    if (!line.trim()) continue;
    const values = csvCells(line);
    if (!headers) {
      headers = values.map((value) => value.toLowerCase());
      const names = new Set(headers);
      if (names.size !== headers.length || headers.some((name) => !columns.has(name))
        || requiredColumns.some((name) => !names.has(name))) throw new Error("invalid_headers");
    } else {
      if (values.length !== headers.length) throw new Error("invalid_width");
      rows.push(Object.fromEntries(headers.map((name, i) => [name, values[i]])));
      if (rows.length > MAX_ROWS) break;
    }
  }
  return rows;
}

export async function POST(request: Request) {
  const type = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type !== "application/json" && type !== "text/csv") return failure(415, "unsupported_content_type");
  const trusted = validateTrustedBrowserRequest(request, { requireJson: type === "application/json" });
  if (!trusted.ok) return failure(trusted.status, trusted.code);
  if (Number(request.headers.get("content-length")) > MAX_BYTES) return failure(413, "request_too_large");
  const verified = await getVerifiedAccessToken({ allowCookieSet: false }).catch(() => null);
  if (!verified?.user?.id || verified.error || !verified.accessToken) return failure(401, "authenticated_actor_required");

  let input: unknown[];
  try {
    const raw = await readInviteBody(request, MAX_BYTES);
    if (raw === null) return failure(413, "request_too_large");
    input = type === "text/csv" ? csvRows(raw) : envelope.parse(JSON.parse(raw)).rows;
  } catch {
    return failure(400, "invalid_request");
  }
  if (!input.length || input.length > MAX_ROWS) return failure(400, "invalid_row_count", { max_rows: MAX_ROWS });
  const rows = [];
  const emails = new Set<string>();
  for (const [index, item] of input.entries()) {
    const parsed = invite.safeParse(item);
    if (!parsed.success || emails.has(parsed.data.email)) return failure(400, "invalid_row", { row: index + 1 });
    emails.add(parsed.data.email);
    rows.push(parsed.data);
  }

  try {
    // The session RPC derives the tenant and actor, and checks the role subset and
    // scope for each row. Return only the validation receipt for this request.
    const batchId = crypto.randomUUID();
    const { data, error } = await verified.client.rpc("tenant_user_invite_bulk_prepare_v1", {
      p_batch_id: batchId, p_rows: rows,
    });
    if (error) {
      // Batch replay conflicts also use 42501. Do not reveal another actor's batch.
      if (error.code === "42501") return failure(403, "invite_batch_not_authorized");
      if (error.code === "22023" || error.code === "22P02") return failure(400, "invalid_request");
      return failure(503, "invite_batch_unavailable");
    }
    if (data?.batch_id !== batchId || data.count !== rows.length) return failure(502, "invalid_receipt");
    return response(200, { batch_id: batchId, count: rows.length });
  } catch {
    return failure(503, "invite_batch_unavailable");
  }
}
