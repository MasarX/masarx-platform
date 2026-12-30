import { decodeJwtPayload, extractToken, getJwtRole, validateInternalEdgeClaims, withEdgeResponseContext } from "./_shared/mod.mjs";

const handler = async (req: Request): Promise<Response> => {
  if (Deno.env.get("METRICS_ECHO_TEST_ENABLED") !== "1") {
    return new Response(null, { status: 404 });
  }
  const token = extractToken(req, { prefer: "authorization", allowWebhookHeader: false, allowQueryParam: false });
  const role = getJwtRole(token);
  if (!token || !role) {
    return new Response(JSON.stringify({ error: "Missing or invalid Authorization token" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  if (role !== "service_role" && role !== "edge_api_caller_role") {
    return new Response(JSON.stringify({ error: "Unauthorized role" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });
  }

  // Native verify_jwt owns signature verification; this is claim defense only.
  const claimPolicy = validateInternalEdgeClaims(decodeJwtPayload(token), role);
  if (!claimPolicy.ok) {
    return new Response(JSON.stringify({ error: claimPolicy.message }), {
      status: claimPolicy.status,
      headers: { "content-type": "application/json" },
    });
  }

  if (req.method === "GET") {
    return new Response(null, { status: 204 });
  }

  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { "content-type": "application/json" },
    });
  }

  const body = await req.json().catch(() => ({}));
  return new Response(JSON.stringify({ received: body, ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(handler));
