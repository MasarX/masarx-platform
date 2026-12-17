import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { parse } from "yaml";
import * as fixtures from "../../e2e/utils/generated-identity";

jest.mock("pg", () => ({ Pool: jest.fn() }));
jest.mock("@supabase/supabase-js", () => ({ createClient: jest.fn() }));

const root = join(__dirname, "../../..");
const e2e = join(root, "tests/e2e");

test("only the shared fixture provisions E2E users", () => {
  const creators = readdirSync(e2e, { recursive: true, encoding: "utf8" })
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && /\bcreateUser\b/.test(readFileSync(join(e2e, file), "utf8")));
  expect(creators).toEqual([join("utils", "generated-identity.ts")]);
});

test("the fixture module exposes no standalone identity creator", () => {
  expect(fixtures).not.toHaveProperty("createGeneratedIdentity");
});

test("the disposable invite step supplies the generated fixture settings", () => {
  const workflow = parse(readFileSync(join(root, ".github/workflows/signed-in-browser.yml"), "utf8"));
  const invite = workflow.jobs.fieldops.steps.find((step: { id: string }) => step.id === "tenant_invite");
  expect(invite.env).toMatchObject({ E2E_ALLOW_MUTATIONS: "1", E2E_MUTATION_ENV: "dedicated" });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

test.each([
  { E2E_ALLOW_MUTATIONS: "" },
  { E2E_ALLOW_MUTATIONS: "true" },
  { E2E_MUTATION_ENV: "shared" },
  { DATABASE_URL: "postgres://database.example.test/db" },
  { DATABASE_URL: "postgres://localhost/db?option=value" },
  { DATABASE_URL: "http://localhost" },
  { SUPABASE_URL: "http://auth.example.test" },
  { SUPABASE_URL: "http://localhost/#fragment" },
  { SUPABASE_URL: "postgres://localhost/db" },
])("invalid fixture settings fail before opening a pool (%j)", async overrides => {
  jest.replaceProperty(process, "env", {
    CI: "true", E2E_ALLOW_MUTATIONS: "1", E2E_MUTATION_ENV: "dedicated",
    DATABASE_URL: "postgres://localhost/db", SUPABASE_URL: "http://localhost",
    ...overrides,
  });
  await expect(fixtures.provisionGeneratedIdentity("ops_admin", { label: "unit" })).rejects.toThrow(/mutations|loopback/i);
  expect(Pool).not.toHaveBeenCalled();
});

test("a local fixture binds identity creation to its own pool and closes it on failure", async () => {
  jest.replaceProperty(process, "env", {
    CI: "true", E2E_ALLOW_MUTATIONS: "1", E2E_MUTATION_ENV: "dedicated",
    DATABASE_URL: "postgresql://localhost/db", SUPABASE_URL: "http://[::1]",
  });
  const end = jest.fn();
  jest.mocked(Pool).mockImplementationOnce(() => ({ end } as unknown as Pool));
  await expect(fixtures.provisionGeneratedIdentity("ops_admin", { label: "unit" })).rejects.toThrow("Auth Admin binding");
  expect(Pool).toHaveBeenCalledWith(expect.objectContaining({ connectionString: process.env.DATABASE_URL }));
  expect(end).toHaveBeenCalledTimes(1);
});
