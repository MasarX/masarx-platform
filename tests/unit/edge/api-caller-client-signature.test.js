const { createHmac, randomBytes } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");

const read = (file) =>
  readFileSync(
    resolve(__dirname, "../../../supabase/functions/api-caller", file),
    "utf8",
  );
let signature;
let invocation;

beforeAll(async () => {
  signature =
    await import("../../../supabase/functions/api-caller/client-signature.mjs");
  invocation =
    await import("../../../supabase/functions/api-caller/invocation.mjs");
});

test("signs the exact body with every current key", async () => {
  const keys = [
    randomBytes(16).toString("hex"),
    randomBytes(16).toString("hex"),
  ];
  const body = JSON.stringify({ event: "test", name: "اختبار" });
  const { "x-masarx-signature": header } =
    await signature.clientSignatureHeaders(keys, body, 1_700_000_000_900);
  const expected = keys.map(
    (key) =>
      `v1=${createHmac("sha256", key).update(`1700000000.${body}`).digest("hex")}`,
  );
  expect(header).toBe(["t=1700000000", ...expected].join(","));
});

test("adds nothing without a key and refuses to send unsigned when signing cannot work", async () => {
  await expect(
    signature.clientSignatureHeaders(undefined, "{}"),
  ).resolves.toEqual({});
  await expect(signature.clientSignatureHeaders([], "{}")).resolves.toEqual({});
  await expect(signature.clientSignatureHeaders([""], "{}")).rejects.toThrow(
    "client_signature_unavailable",
  );
  await expect(
    signature.clientSignatureHeaders(["key"], undefined),
  ).rejects.toThrow("client_signature_unavailable");
});

test("keys come only from the server job and the worker says that it can sign", () => {
  const spec = {
    url: "https://client.example.test",
    signing_secrets: ["server"],
  };
  expect(
    invocation.mergeServerDispatch(spec, { signing_secrets: ["caller"] })
      .signing_secrets,
  ).toEqual(["server"]);
  expect(
    invocation.mergeServerDispatch(
      { url: spec.url },
      { signing_secrets: ["caller"] },
    ),
  ).not.toHaveProperty("signing_secrets");
  expect(() =>
    invocation.validateInvocationPayload({
      job_id: "00000000-0000-4000-8000-000000000001",
      signing_secrets: ["caller"],
    }),
  ).toThrow();
  const source = read("index.ts");
  expect(source).toContain('"x-masarx-client-signing": "1"');
  expect(source.indexOf("enforceEgressPolicy(payload")).toBeLessThan(
    source.indexOf("clientSignatureHeaders(payload.signing_secrets"),
  );
});
