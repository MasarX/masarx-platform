Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const { scenario, marker } = await request.json();
  switch (scenario) {
    case "success":
      return Response.json({ accepted: true, marker }, { status: 201 });
    case "provider_error":
      return Response.json({ error: "simulated_provider_error", marker }, { status: 422 });
    case "timeout":
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return Response.json({ accepted: true, marker });
    default:
      return Response.json({ error: "unknown_scenario" }, { status: 400 });
  }
});
