BEGIN;

-- Partial fixture rewrites preserve partitions and have their own run identity and deleted date range.
CREATE TABLE archive.dev_fixture_purge_receipts (
  run_id bigint PRIMARY KEY CHECK (run_id > 0),
  deleted_rows bigint NOT NULL CHECK (deleted_rows > 0),
  leaves integer NOT NULL CHECK (leaves > 0),
  oldest timestamptz NOT NULL,
  newest timestamptz NOT NULL,
  cutoff timestamptz NOT NULL,
  CHECK (oldest <= newest AND newest < cutoff)
);

ALTER TABLE archive.dev_fixture_purge_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE archive.dev_fixture_purge_receipts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE archive.dev_fixture_purge_receipts TO postgres;
CREATE POLICY dev_fixture_purge_receipts_postgres ON archive.dev_fixture_purge_receipts
  TO postgres USING (true) WITH CHECK (true);

COMMIT;
