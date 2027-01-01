import { createServerClient } from "@masarx/auth/server";
import { toCsvRow } from "@masarx/ui/csv";
import type { NextRequest } from "next/server";
import { auditFilters } from "../../../audit/query";

const columns = [
  "created_at",
  "action",
  "outcome",
  "resource_type",
  "resource_id",
  "actor_type",
  "reason",
  "correlation_id",
  "changes",
];
const headers = { "cache-control": "private, no-store" };

export async function GET(request: NextRequest) {
  const query = request.nextUrl.searchParams;
  const format = query.get("format") === "jsonl" ? "jsonl" : "csv";
  const client = createServerClient({ allowCookieSet: false });
  const { data, error } = await client.rpc("ui_export_portal_client_audit_v1", {
    p_filters: auditFilters((key) => query.get(key)),
  });
  const result = data as {
    rows?: Record<string, unknown>[];
    truncated?: boolean;
  } | null;
  if (!error && result?.truncated === true)
    return Response.json({ error: "narrowFilters" }, { status: 422, headers });
  if (
    error ||
    result?.truncated !== false ||
    !Array.isArray(result.rows) ||
    !result.rows.every(
      (row) => row && typeof row === "object" && !Array.isArray(row),
    )
  )
    return Response.json(
      { error: "exportFailed" },
      { status: error?.code === "42501" ? 403 : 500, headers },
    );

  const lines =
    format === "jsonl"
      ? result.rows.map((row) => JSON.stringify(row))
      : [
          toCsvRow(columns),
          ...result.rows.map((row) =>
            toCsvRow(
              columns.map((column) =>
                column === "changes"
                  ? JSON.stringify(row[column] ?? null)
                  : row[column],
              ),
            ),
          ),
        ];
  return new Response(lines.length ? lines.join("\n") + "\n" : "", {
    headers: {
      ...headers,
      "content-type": `${format === "jsonl" ? "application/x-ndjson" : "text/csv"}; charset=utf-8`,
      "content-disposition": `attachment; filename="audit.${format}"`,
    },
  });
}
