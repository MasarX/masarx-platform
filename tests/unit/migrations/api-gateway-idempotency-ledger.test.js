const fs = require("fs");
const path = require("path");

const migrationPath = path.join(
  process.cwd(),
  "supabase",
  "migrations",
  "20261230101113_api_gateway_idempotency_ledger_v1.sql",
);

describe("API Gateway DEV-04 idempotency ledger", () => {
  const migration = fs.readFileSync(migrationPath, "utf8");
  const clientApiKeysMigration = fs.readFileSync(
    path.join(
      process.cwd(),
      "supabase",
      "migrations",
      "20261226191000_client_api_keys_v1.sql",
    ),
    "utf8",
  );

  const edge = fs.readFileSync(
    path.join(process.cwd(), "supabase", "functions", "api-gateway", "index.ts"),
    "utf8",
  );

  test("replaces the existing gateway signature instead of creating a duplicate", () => {
    const gatewaySignature = /CREATE(?: OR REPLACE)? FUNCTION public\.client_api_gateway_intake_v1\(([\s\S]*?)\)\s*\nRETURNS/;
    const normalizeSignature = (source) => source.match(gatewaySignature)?.[1].replace(/\s+/g, " ").trim();

    expect(clientApiKeysMigration).toContain(
      "CREATE FUNCTION public.client_api_gateway_intake_v1(",
    );
    expect(migration).toContain(
      "CREATE OR REPLACE FUNCTION public.client_api_gateway_intake_v1(",
    );
    expect(migration).not.toContain(
      "CREATE FUNCTION public.client_api_gateway_intake_v1(",
    );
    expect(normalizeSignature(clientApiKeysMigration)).toBe(
      normalizeSignature(migration),
    );
  });

  test("keeps the gateway wrapper contract and closed execute boundary", () => {
    const replacementStart = migration.indexOf(
      "CREATE OR REPLACE FUNCTION public.client_api_gateway_intake_v1(",
    );
    const replacement = migration.slice(replacementStart);

    expect(replacement).toContain("RETURNS JSONB");
    expect(replacement).toContain("SECURITY DEFINER");
    expect(replacement).toContain(
      "public.client_api_gateway_intake_without_idempotency_v1(p_token, p_method, p_path, p_headers, p_body)",
    );
    expect(replacement).toContain(
      "REVOKE ALL ON FUNCTION public.client_api_gateway_intake_v1(TEXT, TEXT, TEXT, JSONB, JSONB)",
    );
    expect(replacement).toContain(
      "REVOKE ALL ON FUNCTION public.client_api_gateway_intake_without_idempotency_v1(TEXT, TEXT, TEXT, JSONB, JSONB)",
    );
  });

  test("uses the tenant and API-key scoped composite ledger key", () => {
    expect(migration).toContain("CREATE TABLE public.client_api_idempotency_ledger");
    expect(migration).toContain("PRIMARY KEY (organization_id, api_key_id, method, path, idempotency_key)");
    expect(migration).toContain("request_fingerprint TEXT NOT NULL");
    expect(migration).toContain("response_status INTEGER NOT NULL");
    expect(migration).toContain("response_headers JSONB NOT NULL");
    expect(migration).toContain("response_body JSONB NOT NULL");
  });

  test("registers the control-plane route projection through an additive extension", () => {
    expect(migration).toContain("CREATE FUNCTION public.client_api_idempotency_persistence_registry_v1()");
    expect(migration).toContain("'surface_id', 'client_api.idempotency_ledger.path'");
    expect(migration).toContain("'table', 'client_api_idempotency_ledger'");
    expect(migration).toContain("'column', 'path'");
    expect(migration).toContain("'sanitizer', 'normalize_api_path'");
    expect(migration).toMatch(
      /COMMENT ON FUNCTION public\.client_api_idempotency_persistence_registry_v1\(\)[\s\S]*REVOKE EXECUTE ON FUNCTION public\.client_api_idempotency_persistence_registry_v1\(\) FROM PUBLIC;/,
    );
  });

  test("concurrent requests serialize on the unique ledger row", () => {
    expect(migration).toContain("ON CONFLICT (organization_id, api_key_id, method, path, idempotency_key) DO NOTHING");
    expect(migration).toContain("FOR UPDATE");
    expect(migration).toContain("The unique insert and the mutation share this transaction");
  });

  test("a timeout retry replays after the original transaction commits", () => {
    expect(migration).toContain("completed_at = clock_timestamp()");
    expect(migration).toContain("response_payload = v_result");
    expect(migration).toContain("RETURN v_ledger.response_payload");
  });

  test("matching retries replay the exact stored status, headers, and body", () => {
    expect(migration).toContain("IF v_ledger.response_payload <> '{}'::jsonb THEN");
    expect(migration).toContain("RETURN v_ledger.response_payload");
    expect(migration).toContain("client_api_gateway_intake_without_idempotency_v1");
  });

  test("rechecks the mutation capability before replaying a stored response", () => {
    expect(migration).toContain("IF v_method = 'POST' AND v_path = '/api/v1/shipments' THEN");
    expect(migration).toContain("v_right := 'shipments.create';");
    expect(migration).toContain("public.client_api_keys_person_may_v1(v_key.owner_user_id, v_key.client_id, v_right)");
    expect(migration).toContain("'error', 'right_not_held'");
    expect(migration).toContain("'correlation_id', v_corr");
  });

  test("mismatched request bodies return deterministic RFC 9457 409 details", () => {
    expect(migration).toContain("application/problem+json");
    expect(migration).toContain("https://masarx.dev/problems/idempotency-key-reused");
    expect(migration).toContain("'idempotency_key_mismatch'");
    expect(migration).toContain("'The Idempotency-Key was already used with a different request fingerprint.'");
  });

  test("different API keys do not share an idempotency record", () => {
    expect(migration).toContain("api_key_id UUID NOT NULL REFERENCES public.client_api_keys(source_id)");
    expect(migration).toContain("AND api_key_id = v_key.source_id");
    expect(migration).toContain("PRIMARY KEY (organization_id, api_key_id, method, path, idempotency_key)");
  });

  test("preserves problem responses at the edge", () => {
    expect(edge).toContain("const problemJson = responseHeaders.get(\"content-type\")?.toLowerCase().startsWith(\"application/problem+json\")");
    expect(edge).toContain("const normalizedBody = action === \"error\" && !problemJson");
    expect(edge).toContain("const responseBodyValue = problemJson");
  });
});
