Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const body = await request.json();
  const { scenario, marker } = body;
  switch (scenario) {
    case "success":
      return Response.json({ accepted: true, marker }, { status: 201 });
    case "provider_error":
      return Response.json({ error: "simulated_provider_error", marker }, { status: 422 });
    case "echo": {
      const headers = Object.fromEntries(
        ["company-id", "content-type", "x-correlation-id"].map((name) => [name, request.headers.get(name)]),
      );
      // Prove what arrived without reflecting the request credential.
      const apiKey = request.headers.get("x-api-key");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKey ?? ""));
      const auth_digest = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const token = crypto.randomUUID();
      return Response.json(
        { method: request.method, headers, body, auth_digest, token },
        { status: 201, headers: { "x-api-key": token } },
      );
    }
    case "unavailable":
      return Response.json({ error: "simulated_provider_unavailable", marker }, { status: 503 });
    case "rate_limit":
      return Response.json(
        { error: "simulated_provider_rate_limit", marker },
        { status: 429, headers: { "retry-after": "30" } },
      );
    case "timeout":
      // Answer only after the caller aborts, so its own deadline is the only clock.
      if (!request.signal.aborted) {
        await new Promise((resolve) => request.signal.addEventListener("abort", resolve, { once: true }));
      }
      return Response.json({ accepted: true, marker });
    default:
      return Response.json({ error: "unknown_scenario" }, { status: 400 });
  }
});
