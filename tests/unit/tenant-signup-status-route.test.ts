import { randomUUID } from "node:crypto";

const verified = jest.fn();
const edge = jest.fn();
jest.mock("@masarx/auth/server", () => ({ getVerifiedAccessToken: verified, createServerReachableFetch: () => edge }));
jest.mock("@masarx/config", () => ({ getPublicConfig: () => ({ supabaseUrl: "https://db.example.test", supabaseAnonKey: "public" }) }));
import { OPTIONS, POST } from "../../apps/portal/app/api/tenant-signup-status/route";

const origin = "https://landing.example.test";
const payload = { action: "status", request_id: randomUUID(), token: randomUUID() + "." + randomUUID() };
function request(source = origin, data: object = payload) {
  const body = JSON.stringify(data);
  return new Request("https://portal.example.test/api/tenant-signup-status", {
    method: "POST", headers: { origin: source, "content-type": "application/json", "content-length": String(body.length) }, body,
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  process.env.NEXT_PUBLIC_LANDING_ORIGIN = origin;
});

test("limits credentialed checks to the exact configured Landing origin and receipt shape", async () => {
  const preflight = OPTIONS(request());
  expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
  expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
  expect(OPTIONS(request(origin + ".example.test")).status).toBe(403);
  expect((await POST(request("null"))).status).toBe(403);
  expect((await POST(request(origin, { ...payload, email: "user@example.test" }))).status).toBe(400);
  expect(verified).not.toHaveBeenCalled();
  verified.mockResolvedValue({ accessToken: randomUUID(), user: { email_confirmed_at: null } });
  expect((await POST(request())).status).toBe(401);
  expect(edge).not.toHaveBeenCalled();
});

test("forwards verified proof only to the configured Edge service and projects the matching decision", async () => {
  const accessToken = randomUUID();
  verified.mockResolvedValue({ accessToken, user: { email_confirmed_at: "2026-01-01T00:00:00Z" } });
  edge.mockResolvedValueOnce(Response.json({ ...payload, ok: true, status: "approved", accessToken }))
    .mockResolvedValueOnce(Response.json({ ok: true, request_id: randomUUID(), status: "approved" }));
  const response = await POST(request());
  const [target, init] = edge.mock.calls[0]!;
  expect(target.href).toBe("https://db.example.test/functions/v1/tenant-signup-intake");
  expect(init.headers.Authorization).toBe("Bearer " + accessToken);
  expect(JSON.parse(init.body)).toEqual(payload);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ ok: true, request_id: payload.request_id, status: "approved" });
  expect((await POST(request())).status).toBe(503);
});
