import { createServerClient } from "@masarx/auth/server";
import { NextRequest } from "next/server";

const keys = [
  "q",
  "category",
  "action",
  "outcome",
  "resource_type",
  "correlation_id",
  "from",
  "to",
];
const csv = (value: unknown) =>
  `"${String(value ?? "").replaceAll('"', '""')}"`;

export async function GET(request: NextRequest) {
  const query = request.nextUrl.searchParams;
  const format = query.get("format") === "jsonl" ? "jsonl" : "csv";
  const filters = Object.fromEntries(
    keys.map((key) => [key, query.get(key) ?? ""]).filter(([, value]) => value),
  );
  const client = createServerClient({ allowCookieSet: false });
  const { data, error } = await client.rpc("ui_export_portal_client_audit_v1", {
    p_filters: filters,
  });
  if (error)
    return new Response(JSON.stringify({ error: error.message }), {
      status: error.code === "42501" ? 403 : 500,
      headers: { "content-type": "application/json" },
    });
  const rows = Array.isArray((data as { rows?: unknown[] } | null)?.rows)
    ? (data as { rows: unknown[] }).rows
    : [];
  if (format === "jsonl")
    return new Response(
      rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      {
        headers: {
          "content-type": "application/x-ndjson; charset=utf-8",
          "content-disposition": 'attachment; filename="audit.jsonl"',
        },
      },
    );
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
  const body =
    [
      columns.join(","),
      ...rows.map((row) => {
        const item = row as Record<string, unknown>;
        return columns
          .map((column) =>
            csv(
              column === "changes"
                ? JSON.stringify(item[column] ?? null)
                : item[column],
            ),
          )
          .join(",");
      }),
    ].join("\n") + "\n";
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="audit.csv"',
    },
  });
}
