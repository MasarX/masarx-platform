import { buildWebHealthResponse } from "../../../shared/web-health";

export const dynamic = "force-dynamic";

export function GET() {
  return buildWebHealthResponse("portal", "GET");
}

export function HEAD() {
  return buildWebHealthResponse("portal", "HEAD");
}
