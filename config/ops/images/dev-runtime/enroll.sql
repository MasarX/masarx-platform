CREATE SCHEMA masarx_dev_slot AUTHORIZATION supabase_admin;
REVOKE ALL ON SCHEMA masarx_dev_slot FROM PUBLIC;

CREATE TABLE masarx_dev_slot.identity (
  slot_id uuid PRIMARY KEY,
  system_identifier text NOT NULL,
  singleton boolean NOT NULL UNIQUE DEFAULT true CHECK (singleton)
);
CREATE TABLE masarx_dev_slot.migration_ledger (
  ordinal integer PRIMARY KEY CHECK (ordinal > 0),
  version text NOT NULL UNIQUE,
  file text NOT NULL,
  digest text NOT NULL
);
CREATE TABLE masarx_dev_slot.releases (
  commit_sha text PRIMARY KEY CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  migration_count integer NOT NULL CHECK (migration_count > 0),
  inventory text NOT NULL,
  installed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE masarx_dev_slot.rollbacks (
  from_commit text NOT NULL REFERENCES masarx_dev_slot.releases,
  to_commit text NOT NULL REFERENCES masarx_dev_slot.releases,
  PRIMARY KEY (from_commit, to_commit),
  CHECK (from_commit <> to_commit)
);
CREATE TABLE masarx_dev_slot.state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  current_commit text REFERENCES masarx_dev_slot.releases,
  in_progress text CHECK (in_progress ~ '^[0-9a-f]{40}$')
);
INSERT INTO masarx_dev_slot.state DEFAULT VALUES;

CREATE ROLE masarx_dev_proof LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
GRANT CONNECT ON DATABASE postgres TO masarx_dev_proof;
GRANT USAGE ON SCHEMA masarx_dev_slot TO masarx_dev_proof;
GRANT SELECT (slot_id) ON masarx_dev_slot.identity TO masarx_dev_proof;
ALTER ROLE masarx_dev_proof IN DATABASE postgres SET search_path = masarx_dev_slot, public, extensions;
