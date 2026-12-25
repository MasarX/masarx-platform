-- The Portal page "When workflows run" lists the events and shows which ones can be changed.
-- Runs with the caller's own access: the view already filters what they may read.
BEGIN;

CREATE OR REPLACE FUNCTION public.ui_list_workflow_events_v1()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'binding_key', i.binding_key,
           'configurability_status', i.configurability_status,
           'registered_stage_count', i.registered_stage_count
         ) ORDER BY i.binding_key), '[]'::jsonb)
    FROM public.workflow_business_action_inventory_v1 i;
$function$;

COMMENT ON FUNCTION public.ui_list_workflow_events_v1()
  IS 'Events that can start a workflow and whether each can be changed. Runs with the caller''s access.';

REVOKE ALL ON FUNCTION public.ui_list_workflow_events_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_list_workflow_events_v1() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.ui_list_workflow_events_v1()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.ui_list_workflow_events_v1();
$function$;

COMMENT ON FUNCTION api.ui_list_workflow_events_v1()
  IS 'api-schema wrapper exposing public.ui_list_workflow_events_v1 to browser clients.';

REVOKE ALL ON FUNCTION api.ui_list_workflow_events_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_list_workflow_events_v1() TO authenticated, service_role;

COMMIT;
