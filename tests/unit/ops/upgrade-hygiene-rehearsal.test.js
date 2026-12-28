const {
  assertNonProductionDatabaseUrl,
  verifyStaticArchitecture,
} = require("../../../scripts/ci-hosted/upgrade-hygiene-rehearsal.cjs");

test("static rehearsal proves the backup, rollback and upgrade guard paths are wired", () => {
  expect(verifyStaticArchitecture()).toEqual({
    migration: "present",
    backup_restore: "present",
    rollback: "present",
  });
});

test.each([
  ["postgres://localhost/masarx", "ci"],
  ["postgresql://db.stg.example.test/masarx", "stg"],
])("accepts a non-production rehearsal URL %s", (url, environment) => {
  expect(assertNonProductionDatabaseUrl(url, environment).protocol).toMatch(
    /^postgres/,
  );
});

test.each([
  ["", "ci", /required/],
  ["https://db.example.test/masarx", "ci", /PostgreSQL/],
  ["postgres://db.production.example/masarx", "stg", /production/],
  ["postgres://localhost/masarx", "prod", /ci, dev or stg/],
])(
  "refuses unsafe rehearsal configuration %s in %s",
  (url, environment, error) => {
    expect(() => assertNonProductionDatabaseUrl(url, environment)).toThrow(
      error,
    );
  },
);
