const { assertEnv } = require("../utils/test-env");

assertEnv(["SUPABASE_URL", "SUPABASE_ANON_KEY"], "component health public API");
const baseUrl = process.env.SUPABASE_URL.trim().replace(/\/+$/g, "");
const anonKey = process.env.SUPABASE_ANON_KEY.trim();

describe("component health public API", () => {
  test("returns only the public status projection", async () => {
    const response = await fetch(
      `${baseUrl}/rest/v1/rpc/public_status_page_v1`,
      {
        method: "POST",
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${anonKey}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toEqual(
      expect.objectContaining({
        overall_status: expect.stringMatching(
          /^(unknown|operational|degraded|down)$/,
        ),
        components: expect.any(Array),
        active_incidents: expect.any(Array),
        scheduled_maintenance: expect.any(Array),
      }),
    );
    expect(JSON.stringify(payload)).not.toContain("metadata");
  });
});
