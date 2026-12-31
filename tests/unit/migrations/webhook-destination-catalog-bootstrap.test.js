const fs = require("node:fs");
const path = require("node:path");

const catalogMigration = path.join(
  process.cwd(),
  "supabase",
  "migrations",
  "20261230101313_webhook_destination_catalog_v1.sql",
);

function catalogSearchIndexStatement(sql) {
  return sql
    .split(";")
    .find((statement) =>
      /CREATE\s+INDEX[\s\S]*?webhook_event_schema_catalog_search_idx/i.test(
        statement,
      ),
    );
}

describe("from-zero migration bootstrap safety", () => {
  test("uses an immutable explicit concatenation for the catalog search index", () => {
    const statement = catalogSearchIndexStatement(
      fs.readFileSync(catalogMigration, "utf8"),
    );

    expect(statement).toBeDefined();
    expect(statement).not.toMatch(/\bconcat_ws\s*\(/i);
    expect(statement).toContain(
      "to_tsvector('simple', COALESCE(event_key, '') ||",
    );
  });
});
