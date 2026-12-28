const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

jest.setTimeout(120000);

const root = resolve(__dirname, "../../..");
const guardSourcePath = join(root, "scripts/deploy/empty-target-guard.sql");
const guardPath = "/tmp/empty-target-guard.sql";
const configuredImage = process.env.POSTGRES17_TEST_IMAGE || "";
const { ensureImage } = require("./dev-database-purge-container.cjs");

function runDocker(args, input) {
  return spawnSync(
    "docker",
    ["--host", "unix:///var/run/docker.sock", ...args],
    {
      cwd: root,
      input,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    },
  );
}

function psql(container, database, sql, options = []) {
  const result = runDocker(
    [
      "exec",
      "-i",
      container,
      "psql",
      "-X",
      "-q",
      "-A",
      "-t",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
      "-d",
      database,
      ...options,
    ],
    sql,
  );
  if (result.status !== 0)
    throw new Error(`psql fixture failed\n${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

const exactBaselineSetup = `
DO $$
DECLARE owner_name text;
BEGIN
  FOREACH owner_name IN ARRAY ARRAY['postgres', 'supabase_admin'] LOOP
    EXECUTE format('SET ROLE %I', owner_name);
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT DELETE, INSERT, MAINTAIN, REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE ON TABLES TO postgres, anon, authenticated, service_role';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, UPDATE, USAGE ON SEQUENCES TO postgres, anon, authenticated, service_role';
    EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO postgres, anon, authenticated, service_role';
    EXECUTE 'RESET ROLE';
  END LOOP;
END $$;
`;

function setupSql(fixture) {
  const history =
    fixture.history === "absent"
      ? ""
      : `
    CREATE SCHEMA supabase_migrations;
    CREATE TABLE supabase_migrations.schema_migrations (version text NOT NULL);
    ${fixture.history === "populated" ? "INSERT INTO supabase_migrations.schema_migrations VALUES ('20260101000000');" : ""}
  `;
  const baseline =
    fixture.catalog === "exact" || fixture.catalog.startsWith("invalid_")
      ? exactBaselineSetup
      : "";
  const mutation =
    {
      invalid_missing_entry:
        "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM postgres, anon, authenticated, service_role; DO $$ BEGIN IF (SELECT count(*) FROM pg_default_acl WHERE defaclnamespace = to_regnamespace('public')) <> 5 THEN RAISE EXCEPTION 'missing-entry fixture did not remove exactly one row'; END IF; END $$;",
      invalid_extra_entry:
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fixture_extra_owner') THEN CREATE ROLE fixture_extra_owner; END IF; END $$; SET ROLE fixture_extra_owner; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon; RESET ROLE;",
      invalid_altered_grant:
        "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE SELECT ON TABLES FROM anon;",
      invalid_grant_option:
        "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO anon WITH GRANT OPTION;",
      invalid_public_object:
        "CREATE TABLE public.fixture_public_object(id integer);",
      invalid_wrong_deptype:
        "UPDATE pg_depend SET deptype = 'n' WHERE ctid = (SELECT ctid FROM pg_depend WHERE classid = 'pg_default_acl'::regclass LIMIT 1);",
      invalid_unmanaged_schema: "CREATE SCHEMA fixture_application;",
      invalid_missing_public: "DROP SCHEMA public CASCADE;",
    }[fixture.catalog] || "";
  return `${history}\n${baseline}\n${mutation}`;
}

function decisionSql() {
  return `
\\set managed_schemas 'fixture_managed,fixture_extension'
SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS has_history \\gset
\\if :has_history
SELECT max(version) IS NULL AS fresh FROM supabase_migrations.schema_migrations \\gset
\\else
\\set fresh true
\\endif
\\if :fresh
\\i ${guardPath}
\\if :empty_target
\\echo accepted
\\else
\\echo rejected
\\endif
\\else
\\echo populated_history
\\endif
`;
}

test("executes the PostgreSQL 17 empty-target guard for clean and drifted catalogs", () => {
  const container = `empty-target-guard-${randomUUID().slice(0, 12)}`;
  const image = configuredImage || ensureImage((args) => runDocker(args));
  const start = runDocker([
    "run",
    "--rm",
    "-d",
    "--name",
    container,
    "-e",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    image,
  ]);
  expect(start.status).toBe(0);
  try {
    let ready = false;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const probe = runDocker([
        "exec",
        container,
        "pg_isready",
        "-U",
        "postgres",
      ]);
      if (probe.status === 0) {
        const stable = runDocker([
          "exec",
          container,
          "pg_isready",
          "-U",
          "postgres",
        ]);
        if (stable.status === 0) {
          ready = true;
          break;
        }
      }
    }
    expect(ready).toBe(true);
    const copy = runDocker([
      "cp",
      guardSourcePath,
      `${container}:${guardPath}`,
    ]);
    expect(copy.status).toBe(0);
    psql(
      container,
      "postgres",
      "CREATE ROLE supabase_admin SUPERUSER; CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; GRANT supabase_admin TO postgres;",
    );

    const cases = [
      ["absent history with zero ACLs", "absent", "zero", "accepted"],
      ["empty history with zero ACLs", "empty", "zero", "accepted"],
      ["absent history with managed baseline", "absent", "exact", "accepted"],
      ["empty history with managed baseline", "empty", "exact", "accepted"],
      ["missing public schema", "absent", "invalid_missing_public", "rejected"],
      [
        "missing managed ACL entry",
        "absent",
        "invalid_missing_entry",
        "rejected",
      ],
      ["extra managed ACL entry", "absent", "invalid_extra_entry", "rejected"],
      ["altered grant", "absent", "invalid_altered_grant", "rejected"],
      ["grant option", "absent", "invalid_grant_option", "rejected"],
      [
        "public object and dependency",
        "absent",
        "invalid_public_object",
        "rejected",
      ],
      ["wrong dependency type", "absent", "invalid_wrong_deptype", "rejected"],
      [
        "unmanaged application schema",
        "absent",
        "invalid_unmanaged_schema",
        "rejected",
      ],
      [
        "populated history parity",
        "populated",
        "invalid_unmanaged_schema",
        "populated_history",
      ],
    ];
    for (const [, history, catalog, expected] of cases) {
      const database = `fixture_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
      psql(container, "postgres", `CREATE DATABASE ${database};`);
      try {
        psql(container, database, setupSql({ history, catalog }));
        expect(psql(container, database, decisionSql())).toBe(expected);
      } finally {
        psql(container, "postgres", `DROP DATABASE ${database};`);
      }
    }
  } finally {
    runDocker(["rm", "-f", container]);
  }
});

test("keeps the executable parent script wired to the SQL guard", () => {
  const script = readFileSync(
    join(root, "scripts/deploy/prepare-executor-plan.sh"),
    "utf8",
  );
  expect(script).toContain("\\i scripts/deploy/empty-target-guard.sql");
});
