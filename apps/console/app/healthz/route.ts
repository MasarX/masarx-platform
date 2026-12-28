import { buildWebHealthResponse } from "../../../shared/web-health";

export const dynamic = "force-dynamic";

export function GET() {
  return buildWebHealthResponse("console", "GET");
}

export function HEAD() {
  return buildWebHealthResponse("console", "HEAD");
}
