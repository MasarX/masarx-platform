import { NextResponse } from "next/server";
import { createUiServerClient } from "@masarx/api/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const payload = await createUiServerClient().rpc("public_status_page_v1");
    return NextResponse.json(
      payload ?? {
        generated_at: new Date().toISOString(),
        overall_status: "unknown",
        components: [],
        active_incidents: [],
        scheduled_maintenance: [],
      },
      {
        headers: {
          "Cache-Control": "public, max-age=30, stale-while-revalidate=60",
        },
      },
    );
  } catch {
    return NextResponse.json(
      { error: { code: "status_unavailable" } },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
