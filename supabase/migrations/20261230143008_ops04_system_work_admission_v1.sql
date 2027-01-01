-- SYS-07 caps are additional to OPS-04 weighted service and token windows.
BEGIN;
SET LOCAL lock_timeout = '10s';
COMMENT ON TABLE public.system_work_noisy_neighbor_policy IS
  'Enabled tenant overrides, otherwise system limits. Applied by workers using the SystemWork admission functions.';

-- One record per successful batch, never a copy of a work item or a policy.
-- Positions are cumulative, so the oldest and newest live records suffice
-- even for a large budget. Expired records are pruned on the next debit.
CREATE TABLE public.system_work_charges (
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  queue_key text NOT NULL CHECK (btrim(queue_key) <> ''),
  position bigint NOT NULL,
  latest boolean NOT NULL DEFAULT true,
  units integer NOT NULL CHECK (units > 0),
  charged_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id, queue_key, position)
);
-- Each queue and tenant has a single cumulative head.
CREATE UNIQUE INDEX system_work_charges_head_idx
  ON public.system_work_charges (organization_id, queue_key) WHERE latest;
CREATE INDEX system_work_charges_time_idx
  ON public.system_work_charges (organization_id, queue_key, charged_at, position);
ALTER TABLE public.system_work_charges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.system_work_charges FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor;
GRANT ALL ON public.system_work_charges TO postgres;
CREATE POLICY system_work_charges_private ON public.system_work_charges
  FOR ALL TO service_role USING (false) WITH CHECK (false);

-- Count leases and resolve policy in new statements after taking this lock.
-- A transaction snapshot can miss a policy activated before lock acquisition,
-- and prepaid handoffs have no debit to detect the conflict. PostgreSQL gives
-- READ UNCOMMITTED the same statement snapshots as READ COMMITTED.
CREATE FUNCTION public.system_work_try_lock_v1(p_queue_key text, p_organization_id uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $function$
  SELECT CASE WHEN current_setting('transaction_isolation') IN ('read committed', 'read uncommitted')
                   AND p_organization_id IS NOT NULL AND COALESCE(btrim(p_queue_key), '') <> ''
    THEN pg_try_advisory_xact_lock(hashtextextended('system_work:' || p_queue_key || ':' || p_organization_id, 0))
    ELSE false END;
$function$;

-- NULL means no SYS policy. Zero means exhausted, invalid or contended.
-- Recheck on debit to catch nested claims in the same transaction too.
CREATE FUNCTION public.system_work_remaining_v1(p_queue_key text, p_organization_id uuid, p_active integer)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $function$
DECLARE
  policy public.system_work_noisy_neighbor_policy;
  cutoff timestamptz := clock_timestamp() - interval '60 seconds';
  used bigint;
BEGIN
  IF COALESCE(p_active, -1) < 0
     OR NOT public.system_work_try_lock_v1(p_queue_key, p_organization_id) THEN RETURN 0; END IF;
  policy := public.system_work_resolve_policy_v1(p_queue_key, p_organization_id);
  IF policy.id IS NULL THEN RETURN NULL; END IF;
  IF p_active >= policy.max_inflight THEN RETURN 0; END IF;

  SELECT head.position - first_live.position + first_live.units INTO used
  FROM public.system_work_charges head
  JOIN public.system_work_charges first_live USING (organization_id, queue_key)
  WHERE head.organization_id = p_organization_id AND head.queue_key = p_queue_key
    AND head.latest AND first_live.charged_at > cutoff
  ORDER BY first_live.charged_at, first_live.position LIMIT 1;
  RETURN greatest(0, least(policy.max_inflight - p_active, policy.max_per_minute - COALESCE(used, 0)));
END;
$function$;

CREATE FUNCTION public.system_work_capacity_v1(
  p_queue_key text, p_organization_id uuid, p_active integer, p_requested integer
)
RETURNS integer LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $function$
  SELECT CASE WHEN p_requested > 0 THEN
    least(p_requested, public.system_work_remaining_v1(p_queue_key, p_organization_id, p_active))
    ELSE 0 END;
$function$;

CREATE FUNCTION public.system_work_charge_v1(p_queue_key text, p_organization_id uuid, p_count integer)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $function$
DECLARE
  remaining integer;
  last_charge public.system_work_charges;
  stamp timestamptz;
BEGIN
  IF p_count = 0 THEN RETURN; END IF;
  remaining := public.system_work_remaining_v1(p_queue_key, p_organization_id, 0);
  IF COALESCE(p_count, -1) < 0 OR p_count > remaining THEN
    RAISE EXCEPTION 'invalid, exhausted or contended system work debit' USING ERRCODE = '55000';
  END IF;
  IF remaining IS NULL THEN RETURN; END IF;
  UPDATE public.system_work_charges SET latest = false
  WHERE organization_id = p_organization_id AND queue_key = p_queue_key AND latest
  RETURNING * INTO last_charge;
  stamp := greatest(clock_timestamp(), last_charge.charged_at);
  INSERT INTO public.system_work_charges (organization_id, queue_key, position, units, charged_at)
  VALUES (p_organization_id, p_queue_key, COALESCE(last_charge.position, 0) + p_count, p_count, stamp);
  DELETE FROM public.system_work_charges WHERE organization_id = p_organization_id AND queue_key = p_queue_key
    AND charged_at <= stamp - interval '60 seconds';
END;
$function$;

REVOKE ALL ON FUNCTION public.system_work_try_lock_v1(text, uuid), public.system_work_remaining_v1(text, uuid, integer),
  public.system_work_capacity_v1(text, uuid, integer, integer), public.system_work_charge_v1(text, uuid, integer)
  FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.system_work_try_lock_v1(text, uuid), public.system_work_remaining_v1(text, uuid, integer),
  public.system_work_capacity_v1(text, uuid, integer, integer), public.system_work_charge_v1(text, uuid, integer)
  TO postgres;
COMMIT;
