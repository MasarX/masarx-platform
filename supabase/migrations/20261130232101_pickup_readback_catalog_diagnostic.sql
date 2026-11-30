DO $diagnostic$
BEGIN
  RAISE EXCEPTION USING MESSAGE =
    E'PICKUP_READBACK_CATALOG_BEGIN\n'
    || pg_catalog.pg_get_functiondef('public.resolve_fieldops_pickups_v1(text,jsonb)'::regprocedure)
    || 'PICKUP_READBACK_CATALOG_END';
END;
$diagnostic$;
