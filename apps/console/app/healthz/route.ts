import { buildWebHealthResponse } from "../../../shared/web-health";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return buildWebHealthResponse("console", request);
}

export const HEAD = GET;
