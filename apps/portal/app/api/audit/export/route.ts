import { createServerClient } from "@masarx/auth/server";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { auditFilters, pendingExport } from "../../../audit/query";

const headers = { "cache-control": "private, no-store" };
const format = z.enum(["csv", "jsonl"]);
const requestSchema = z.strictObject({
  format,
  filters: z.record(z.string(), z.string()),
});
function failure(status = 500) {
  return Response.json({ error: "exportFailed" }, { status, headers });
}

// Transport exceptions must have the same private response as returned RPC errors.
export async function POST(request: NextRequest) {
  return enqueue(request).catch(() => failure());
}

async function enqueue(request: NextRequest) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
    return failure(415);
  const body = requestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return failure(400);
  const client = createServerClient({ allowCookieSet: false });
  const { data, error } = await client.rpc("ui_create_portal_audit_export_v1", {
    p_format: body.data.format,
    p_filters: auditFilters((key) => body.data.filters[key]),
  });
  if (error)
    return failure(
      error.code === "42501" ? 403 : error.code === "22023" ? 400 : 500,
    );
  const job = pendingExport.safeParse(data);
  if (!job.success) return failure();
  return Response.json(job.data, { status: 202, headers });
}

export async function GET(request: NextRequest) {
  return retrieve(request).catch(() => failure());
}

async function retrieve(request: NextRequest) {
  const id = z.guid().safeParse(request.nextUrl.searchParams.get("id"));
  if (!id.success) return failure(400);
  const client = createServerClient({ allowCookieSet: false });
  const { data, error } = await client.rpc("ui_get_portal_audit_export_v1", {
    p_id: id.data,
  });
  if (error)
    return failure(
      error.code === "42501" ? 403 : error.code === "22023" ? 404 : 500,
    );
  if (data?.id !== id.data) return failure();
  const progress = pendingExport.safeParse(data);
  if (progress.success)
    return Response.json(progress.data, { status: 202, headers });
  if (data.status === "expired") return failure(410);
  if (data.status === "failed" && data.error_code === "access_revoked")
    return failure(403);
  if (data.status === "failed" && data.error_code === "export_row_limit")
    return Response.json({ error: "narrowFilters" }, { status: 422, headers });
  const ready = z
    .object({
      status: z.literal("ready"),
      format,
      content: z.string(),
      checksum_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .safeParse(data);
  if (!ready.success) return failure();
  const job = ready.data;
  return new Response(job.content, {
    headers: {
      ...headers,
      "content-type": `${job.format === "jsonl" ? "application/x-ndjson" : "text/csv"}; charset=utf-8`,
      "content-disposition": `attachment; filename="audit.${job.format}"`,
      "x-checksum-sha256": job.checksum_sha256,
    },
  });
}
