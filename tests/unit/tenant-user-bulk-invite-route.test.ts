const getVerifiedAccessToken = jest.fn();
const rpc = jest.fn();
jest.mock("server-only", () => ({}));
jest.mock("@masarx/auth", () => ({
  ...jest.requireActual("../../packages/auth/src/request-guard"),
  getVerifiedAccessToken,
}));
import { POST } from "../../apps/console/app/api/tenant-user-invites/bulk/route";

const origin = "https://console.example.test";
const role = "9c78866b-1746-48d5-a31a-72179ced9b99";
const scope = "ea53ab2d-c6b5-4142-ad93-1c90660a6846";
const row = { email: "one@example.test", full_name: "Example", user_type: "manager", role_id: role };
const header = "email,full_name,user_type,role_id";
const csv = `${header}\n${Object.values(row).join(",")}`;
function request(body: BodyInit, type = "text/csv", headers = {}) {
  return new Request(`${origin}/api/tenant-user-invites/bulk`, {
    method: "POST", headers: { origin, "content-type": type, ...headers }, body,
  });
}
function json(rows: unknown[], extra = {}) {
  return request(JSON.stringify({ rows, ...extra }), "application/json; charset=utf-8");
}

beforeEach(() => {
  jest.resetAllMocks();
  getVerifiedAccessToken.mockResolvedValue({ user: { id: "actor" }, accessToken: "verified", client: { rpc } });
  rpc.mockImplementation(async (_, { p_batch_id, p_rows }) => ({
    data: { batch_id: p_batch_id, count: p_rows.length },
    error: null,
  }));
});

test("validates one authenticated CSV batch and exposes no row or provider details", async () => {
  rpc.mockImplementationOnce(async (_, { p_batch_id, p_rows }) => ({
    data: { batch_id: p_batch_id, count: p_rows.length, rows: [{ email: row.email, receipt: { provider_state: "ready" } }] },
  }));
  const res = await POST(request(`\ufeff${header},access_scope_type,access_scope_id\r\n` +
    ` ONE@example.test ,"مثال, ""أ""",manager,${role},,\r\n` +
    `two@example.test,Two,client_admin,${role},client,${scope}\r\n`, "text/csv; charset=UTF-8"));
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const receipt = await res.json();
  expect(receipt).toEqual({ batch_id: expect.stringMatching(/^[a-f0-9-]{36}$/), count: 2 });
  expect(getVerifiedAccessToken).toHaveBeenCalledWith({ allowCookieSet: false });
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc).toHaveBeenCalledWith("tenant_user_invite_bulk_prepare_v1", {
    p_batch_id: receipt.batch_id,
    p_rows: [
      { ...row, full_name: 'مثال, "أ"', access_scope_type: "tenant", access_scope_id: null },
      { email: "two@example.test", full_name: "Two", user_type: "client_admin", role_id: role,
        access_scope_type: "client", access_scope_id: scope },
    ],
  });
});

test.each(["CSV", "JSON"])("%s bounds email before the email format check and preserves the 320-character boundary", async (type) => {
  const suffix = "@example.test";
  const boundary = "A".repeat(320 - suffix.length) + suffix;
  const oversized = "A" + boundary;
  const submit = (email: string) => POST(type === "CSV"
    ? request(csv.replace(row.email, email))
    : json([{ ...row, email }]));

  // Only count email checks. Zod also uses a regex to measure Unicode length.
  const probe = jest.spyOn(RegExp.prototype, "test");
  const checkedFormat = (value: string) => probe.mock.calls.some(([input], index) =>
    input === value && probe.mock.contexts[index]?.source.includes("@"));
  try {
    const denied = await submit(oversized);
    expect(denied.status).toBe(400);
    expect(await denied.json()).toEqual({ ok: false, code: "invalid_row", row: 1 });
    expect(rpc).not.toHaveBeenCalled();
    expect(checkedFormat(oversized)).toBe(false);

    const accepted = await submit(` ${boundary} `);
    expect(accepted.status).toBe(200);
    expect(checkedFormat(boundary)).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][1].p_rows[0].email).toBe(boundary.toLowerCase());
  } finally {
    probe.mockRestore();
  }
});

test("accepts 500 distinct JSON rows in one RPC and rejects the next row", async () => {
  const rows = Array.from({ length: 500 }, (_, index) => ({ ...row, email: `person${index}@example.test` }));
  const response = await POST(json(rows));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ batch_id: rpc.mock.calls[0][1].p_batch_id, count: 500 });
  expect(rpc.mock.calls[0][1].p_rows).toHaveLength(500);
  expect((await POST(json([...rows, row]))).status).toBe(400);
  expect(rpc).toHaveBeenCalledTimes(1);
});

const second = { ...row, email: "two@example.test" };
test.each([
  null, [], 5, { ...second, full_name: " " }, { ...second, full_name: "a".repeat(201) },
  { ...second, email: "ONE@example.test" }, { ...second, email: "bad" }, { ...second, user_type: {} },
  { ...second, role_id: "bad" }, { ...second, access_scope_type: "platform" },
  { ...second, access_scope_id: scope }, { ...second, access_scope_type: "sender" },
  { ...second, organization_id: scope }, { ...second, actor_user_id: role }, { ...second, action: "resend" },
].map((item) => ({ item })))("refuses the whole batch on invalid JSON row %#", async ({ item }) => {
  const res = await POST(json([row, item, { ...row, email: "three@example.test" }]));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ ok: false, code: "invalid_row", row: 2 });
  expect(rpc).not.toHaveBeenCalled();
});

test.each([
  request(csv.replace("full_name", "email")), request(csv.replace("role_id", "actor_user_id")),
  request(csv + ",extra"), request(csv.replace("Example", 'Exam"ple"')), request(csv.replace("Example", '"Example"x')),
  request(csv.replace("Example", '"Example')), request(new Uint8Array([0xff])), request("{}", "application/json"),
  json([]), json([row], { batch_id: scope }), json([row], { organization_id: scope }),
])("rejects malformed CSV, invalid UTF-8 or an invalid JSON envelope %#", async (req) => {
  expect((await POST(req)).status).toBe(400);
  expect(rpc).not.toHaveBeenCalled();
});

test("enforces byte limits with and without an honest content length", async () => {
  const oversized = request(csv, "text/csv", { "content-length": "1048577" });
  expect((await POST(oversized)).status).toBe(413);
  expect(oversized.bodyUsed).toBe(false);
  const streamed = request("س".repeat(524289), "text/csv", { "content-length": "1" });
  expect((await POST(streamed)).status).toBe(413);
  expect(rpc).not.toHaveBeenCalled();
});

test("checks the actual media type, browser origin and actor before reading the file", async () => {
  expect((await POST(request(csv, "text/csv-bad"))).status).toBe(415);
  expect((await POST(request(csv, "text/csv", { origin: "https://other.example.test" }))).status).toBe(403);
  expect(getVerifiedAccessToken).not.toHaveBeenCalled();
  getVerifiedAccessToken.mockResolvedValue({ user: { id: "actor" }, client: { rpc }, accessToken: null });
  const req = json([row]);
  expect((await POST(req)).status).toBe(401);
  expect(req.bodyUsed).toBe(false);
  expect(rpc).not.toHaveBeenCalled();
});

test.each(["role_outside_tenant", "tenant_manager_required", "incompatible_user_scope", "role_not_delegable",
  "tenant_user_invite_bulk:batch_conflict"])(
  "honors SQL denial for %s without exposing actor or recipient details", async (message) => {
    rpc.mockResolvedValue({ error: { code: "42501", message, details: row.email } });
    const res = await POST(json([row]));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, code: "invite_batch_not_authorized" });
  },
);

test.each([
  ["22023", 400, "invalid_request"], ["22P02", 400, "invalid_request"],
  ["55000", 503, "invite_batch_unavailable"], ["XX000", 503, "invite_batch_unavailable"],
])("maps SQL error %s to a safe public response", async (code, status, reason) => {
  rpc.mockResolvedValue({ error: { code, message: row.email } });
  const res = await POST(json([row]));
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ ok: false, code: reason });
});

test("never accepts a receipt for another batch, a partial count or a failed RPC", async () => {
  rpc.mockResolvedValueOnce({ data: { batch_id: scope, count: 1, rows: [row] } })
    .mockImplementationOnce(async (_, args) => ({ data: { batch_id: args.p_batch_id, count: 0 } }))
    .mockRejectedValueOnce(new Error(row.email));
  for (const status of [502, 502, 503]) {
    const res = await POST(json([row]));
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ ok: false, code: status === 502 ? "invalid_receipt" : "invite_batch_unavailable" });
  }
});
