BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Tracking resolves one winning row. Seed every current scope lacking the key,
-- without replacing an explicit list (including an empty change window).
DO $migration$
DECLARE
  v_setting RECORD;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'public_tracking_policy'
      AND sv.value #> '{actions,delivery_option,allowed_statuses}' IS NULL
    ORDER BY s.id
    FOR UPDATE OF s, sv
  LOOP
    PERFORM public.upsert_settings_value_v1(
      'public_tracking_policy', v_setting.scope_type, v_setting.scope_id,
      public.deep_merge_jsonb(v_setting.value, '{
        "actions":{"delivery_option":{"allowed_statuses":["created","pending","pending_dispatch","in_transit"]}}
      }'::jsonb),
      'migration:20261225093100_public_tracking_delivery_option_statuses_v1.sql', v_setting.schema_version,
      'Expose the existing delivery option change window in the tracking policy'
    );
  END LOOP;
END;
$migration$;

CREATE OR REPLACE FUNCTION public.public_tracking_delivery_option_choices_v1(p_shipment public.shipments, p_policy jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_allowed_statuses jsonb := p_policy #> '{actions,delivery_option,allowed_statuses}';
  v_current text := COALESCE(p_shipment.metadata #>> '{recipient_delivery_option,option}', 'home_delivery');
  v_choices jsonb := '[]'::jsonb;
  v_place boolean := false;
BEGIN
  IF jsonb_typeof(v_allowed_statuses) = 'array'
    AND v_allowed_statuses ? p_shipment.status
    AND public.is_active_lookup_value_v1('shipment_status', p_shipment.status)
    AND COALESCE(p_shipment.service_type, '') = 'delivery'
    AND p_shipment.metadata->'recipient_delivery_option_switched_back' IS DISTINCT FROM 'true'::jsonb
    AND NOT EXISTS (
      SELECT 1 FROM public.route_stops rs
      JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
      WHERE (rs.organization_id, rs.client_id, rs.shipment_id) =
        (p_shipment.organization_id, p_shipment.client_id, p_shipment.id)
        AND rr.status = 'in_progress'
    ) THEN
    IF v_current <> 'home_delivery' THEN
      v_choices := '["home_delivery"]'::jsonb;
    ELSE
      IF public.public_tracking_bool_v1(p_policy, '{actions,delivery_option,branch_pickup_enabled}', false) THEN
        v_choices := v_choices || '"branch_pickup"'::jsonb;
      END IF;
      v_place := COALESCE(p_shipment.cod_amount, 0) = 0
        AND public.public_tracking_bool_v1(p_policy, '{actions,delivery_option,safe_place_enabled}', false);
      IF v_place THEN
        v_choices := v_choices || '"safe_place"'::jsonb;
      END IF;
      IF jsonb_array_length(v_choices) > 0 THEN
        v_choices := '["home_delivery"]'::jsonb || v_choices;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'changes_open', jsonb_array_length(v_choices) > 0,
    'choices', v_choices, 'branches', '[]'::jsonb,
    'safe_place', CASE WHEN v_place THEN jsonb_build_object(
      'places', jsonb_build_array('reception', 'neighbour', 'other'),
      'consent_copy', p_policy #> '{actions,delivery_option,consent_copy}'
    ) END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.public_tracking_delivery_option_choices_v1(public.shipments, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_delivery_option_choices_v1(public.shipments, jsonb) TO service_role;

COMMIT;
