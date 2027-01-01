-- Wait for the runner's single bigint advisory lock from the separate CLI session.
-- Even if the runner disappears, this revision must never commit.
DO $$
DECLARE
  runner_key bigint;
BEGIN
  SELECT (l.classid::bigint << 32) | l.objid::bigint INTO STRICT runner_key
  FROM pg_locks l JOIN pg_stat_activity a USING (pid)
  WHERE a.application_name = 'masarx-migrate' AND l.locktype = 'advisory'
    AND l.granted AND l.objsubid = 1;
  PERFORM pg_advisory_xact_lock(runner_key);
  RAISE EXCEPTION 'Recovery rehearsal barrier released';
END;
$$;
