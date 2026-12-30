import "server-only";
import {
  getVerifiedAccessToken,
  validateTrustedBrowserRequest,
} from "@masarx/auth";

type JsonRecord = Record<string, unknown>;
const MAX_BYTES = 1_048_576;
const MAX_ROWS = 500;
const CSV_CONTENT_TYPE = "text/csv";
const response = (status: number, body: JsonRecord) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });

function parseCsv(input: string): JsonRecord[] {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quoted) {
      if (char === '"' && input[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (char === "\n") {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = "";
    } else if (char !== "\r") cell += char;
  }
  if (quoted) throw new Error("invalid_csv_quotes");
  if (cell || row.length) {
    row.push(cell.trim());
    rows.push(row);
  }
  const headers = (rows.shift() ?? []).map((header) =>
    header.trim().toLowerCase(),
  );
  const required = ["email", "full_name", "user_type", "role_id"];
  if (
    headers.length === 0 ||
    required.some((header) => !headers.includes(header))
  )
    throw new Error("invalid_csv_headers");
  return rows
    .filter((values) => values.some(Boolean))
    .map((values) =>
      Object.fromEntries(
        headers.map((header, index) => [header, values[index] ?? ""]),
      ),
    );
}

async function readBody(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0,
    text = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return text + decoder.decode();
      bytes += next.value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error("request_too_large");
      }
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const isJson = contentType.includes("application/json");
  const isCsv = contentType.includes(CSV_CONTENT_TYPE);
  if (!isJson && !isCsv)
    return response(415, { ok: false, code: "unsupported_content_type" });
  const trusted = validateTrustedBrowserRequest(request, {
    requireJson: isJson,
  });
  if (!trusted.ok)
    return response(trusted.status, { ok: false, code: trusted.code });
  const verified = await getVerifiedAccessToken({ allowCookieSet: false });
  if (verified.error || !verified.user?.id || !verified.accessToken) {
    return response(401, { ok: false, code: "authenticated_actor_required" });
  }
  let rows: JsonRecord[];
  try {
    const raw = await readBody(request);
    if (!raw) throw new Error("invalid_request");
    if (isJson) {
      const parsed = JSON.parse(raw) as JsonRecord;
      rows = Array.isArray(parsed.rows)
        ? parsed.rows.filter((value): value is JsonRecord =>
            Boolean(
              value && typeof value === "object" && !Array.isArray(value),
            ),
          )
        : [];
    } else {
      rows = parseCsv(raw);
    }
  } catch (error) {
    const code =
      error instanceof Error && error.message === "request_too_large"
        ? "request_too_large"
        : "invalid_request";
    return response(code === "request_too_large" ? 413 : 400, {
      ok: false,
      code,
    });
  }
  if (rows.length === 0 || rows.length > MAX_ROWS)
    return response(400, {
      ok: false,
      code: "invalid_row_count",
      max_rows: MAX_ROWS,
    });
  try {
    const batchId = crypto.randomUUID();
    const { data, error } = await verified.client.rpc(
      "tenant_user_invite_bulk_prepare_v1",
      {
        p_batch_id: batchId,
        p_rows: rows,
      },
    );
    if (error)
      return response(error.code === "42501" ? 403 : 400, {
        ok: false,
        code: "invite_batch_not_authorized",
      });
    return response(202, { ok: true, batch_id: batchId, result: data });
  } catch {
    return response(400, { ok: false, code: "invite_batch_not_authorized" });
  }
}
