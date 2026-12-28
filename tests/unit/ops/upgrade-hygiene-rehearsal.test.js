const {
  assertNonProductionDatabaseUrl,
  verifyStaticArchitecture,
} = require("../../../scripts/ci-hosted/upgrade-hygiene-rehearsal.cjs");

const SYNTHETIC_NON_PROD_REF = "abcdefghijklmnopqrst";
const SYNTHETIC_OTHER_REF = "zyxwvutsrqponmlkjihg";
const SYNTHETIC_PROD_REF = "pqrstuvwxyzabcdefghi";

test("static rehearsal proves the backup, rollback and upgrade guard paths are wired", () => {
  expect(verifyStaticArchitecture()).toEqual({
    migration: "present",
    backup_restore: "present",
    rollback: "present",
  });
});

test.each([
  ["ci-loopback-localhost", "postgres://localhost/masarx", "ci", {}],
  ["dev-loopback-ipv4", "postgresql://127.0.0.1:54322/postgres", "dev", {}],
  ["ci-loopback-ipv6", "postgresql://[::1]:54322/postgres", "ci", {}],
  [
    "stg-explicit-allowlisted-host",
    "postgresql://db.stg.example.test/masarx",
    "stg",
    { allowedHosts: "db.stg.example.test" },
  ],
  [
    "stg-explicit-allowlisted-supabase-pooler",
    `postgresql://postgres.${SYNTHETIC_NON_PROD_REF}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`,
    "stg",
    {
      allowedHosts: "aws-0-eu-central-1.pooler.supabase.com",
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
  ],
  [
    "dev-explicit-allowlisted-supabase-direct",
    `postgresql://postgres@db.${SYNTHETIC_NON_PROD_REF}.supabase.co:5432/postgres`,
    "dev",
    {
      allowedHosts: `db.${SYNTHETIC_NON_PROD_REF}.supabase.co`,
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
  ],
])(
  "accepts allowlisted non-production rehearsal URL (%s)",
  (_label, url, environment, options) => {
    expect(
      assertNonProductionDatabaseUrl(url, environment, options).protocol,
    ).toMatch(/^postgres/);
  },
);

test.each([
  ["empty-url", "", "ci", {}, /required/],
  ["non-postgres-protocol", "https://localhost/masarx", "ci", {}, /PostgreSQL/],
  ["prod-env", "postgres://localhost/masarx", "prod", {}, /ci, dev or stg/],
  [
    "unlisted-remote-host-fails-closed",
    "postgresql://db.stg.example.test/masarx",
    "stg",
    { allowedHosts: "" },
    /explicit non-production allowlist/,
  ],
  [
    "remote-host-not-in-allowlist",
    "postgresql://db.other.example.test/masarx",
    "stg",
    { allowedHosts: "db.stg.example.test" },
    /explicit non-production allowlist/,
  ],
  [
    "wildcard-in-allowlist-refused",
    "postgresql://db.stg.example.test/masarx",
    "stg",
    { allowedHosts: "*.example.test" },
    /without wildcards/,
  ],
  [
    "trailing-dot-loopback-host-refused",
    "postgres://localhost./masarx",
    "ci",
    {},
    /trailing or empty DNS labels/,
  ],
  [
    "trailing-dot-supabase-direct-host-refused",
    `postgresql://postgres@db.${SYNTHETIC_NON_PROD_REF}.supabase.co.:5432/postgres`,
    "dev",
    {
      allowedHosts: `db.${SYNTHETIC_NON_PROD_REF}.supabase.co.`,
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
    /trailing or empty DNS labels/,
  ],
  [
    "trailing-dot-supabase-pooler-host-refused",
    `postgresql://postgres.${SYNTHETIC_NON_PROD_REF}@aws-0-eu-central-1.pooler.supabase.com.:5432/postgres`,
    "stg",
    {
      allowedHosts: "aws-0-eu-central-1.pooler.supabase.com.",
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
    /trailing or empty DNS labels/,
  ],
  [
    "trailing-dot-in-allowlist-refused",
    "postgresql://db.stg.example.test/masarx",
    "stg",
    { allowedHosts: "db.stg.example.test." },
    /trailing or empty DNS labels/,
  ],
  [
    "production-host-refused-even-if-allowlisted",
    "postgres://db.production.example/masarx",
    "stg",
    { allowedHosts: "db.production.example" },
    /production/,
  ],
  [
    "supabase-pooler-missing-project-ref",
    `postgresql://postgres.${SYNTHETIC_NON_PROD_REF}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`,
    "stg",
    {
      allowedHosts: "aws-0-eu-central-1.pooler.supabase.com",
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
    /REHEARSAL_ALLOWED_PROJECT_REF is required/,
  ],
  [
    "supabase-pooler-missing-prod-project-ref",
    `postgresql://postgres.${SYNTHETIC_NON_PROD_REF}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`,
    "stg",
    {
      allowedHosts: "aws-0-eu-central-1.pooler.supabase.com",
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
    },
    /REHEARSAL_PROD_PROJECT_REF is required/,
  ],
  [
    "supabase-direct-missing-prod-project-ref",
    `postgresql://postgres@db.${SYNTHETIC_NON_PROD_REF}.supabase.co:5432/postgres`,
    "dev",
    {
      allowedHosts: `db.${SYNTHETIC_NON_PROD_REF}.supabase.co`,
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
    },
    /REHEARSAL_PROD_PROJECT_REF is required/,
  ],
  [
    "supabase-direct-invalid-prod-project-ref",
    `postgresql://postgres@db.${SYNTHETIC_NON_PROD_REF}.supabase.co:5432/postgres`,
    "dev",
    {
      allowedHosts: `db.${SYNTHETIC_NON_PROD_REF}.supabase.co`,
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: "invalid-ref",
    },
    /REHEARSAL_PROD_PROJECT_REF is required/,
  ],
  [
    "ambiguous-supabase-pooler-host-refused",
    `postgresql://postgres.${SYNTHETIC_NON_PROD_REF}@custom.pooler.supabase.com:5432/postgres`,
    "stg",
    {
      allowedHosts: "custom.pooler.supabase.com",
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
    /ambiguous Supabase hostnames are refused/,
  ],
  [
    "ambiguous-supabase-replica-host-refused",
    `postgresql://postgres@replica.${SYNTHETIC_NON_PROD_REF}.supabase.co:5432/postgres`,
    "stg",
    {
      allowedHosts: `replica.${SYNTHETIC_NON_PROD_REF}.supabase.co`,
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
    /ambiguous Supabase hostnames are refused/,
  ],
  [
    "ambiguous-supabase-alt-tld-host-refused",
    `postgresql://postgres@db.${SYNTHETIC_NON_PROD_REF}.supabase.net:5432/postgres`,
    "stg",
    {
      allowedHosts: `db.${SYNTHETIC_NON_PROD_REF}.supabase.net`,
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
    /ambiguous Supabase hostnames are refused/,
  ],
  [
    "supabase-pooler-mismatched-project-ref",
    `postgresql://postgres.${SYNTHETIC_OTHER_REF}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`,
    "stg",
    {
      allowedHosts: "aws-0-eu-central-1.pooler.supabase.com",
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_PROD_REF,
    },
    /username must match/,
  ],
  [
    "supabase-pooler-matches-prod-ref-refused",
    `postgresql://postgres.${SYNTHETIC_NON_PROD_REF}@aws-0-eu-central-1.pooler.supabase.com:5432/postgres`,
    "stg",
    {
      allowedHosts: "aws-0-eu-central-1.pooler.supabase.com",
      allowedProjectRef: SYNTHETIC_NON_PROD_REF,
      prodProjectRef: SYNTHETIC_NON_PROD_REF,
    },
    /production project refs are refused/,
  ],
  [
    "libpq-host-query-override-refused",
    "postgresql://localhost:5432/postgres?host=db.example.test",
    "ci",
    {},
    /override connection target via host/,
  ],
  [
    "libpq-hostaddr-query-override-refused",
    "postgresql://localhost:5432/postgres?hostaddr=192.0.2.10",
    "ci",
    {},
    /override connection target via hostaddr/,
  ],
])(
  "refuses unsafe rehearsal configuration (%s)",
  (_label, url, environment, options, error) => {
    expect(() =>
      assertNonProductionDatabaseUrl(url, environment, options),
    ).toThrow(error);
  },
);
