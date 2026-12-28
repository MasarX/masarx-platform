-- Apply trusted executor policy rewrites only when a policy is out of date.
-- The landed list-read migration remains byte-for-byte unchanged. This isolated,
-- idempotent pass avoids taking AccessExclusive locks for already-correct policies.
-- Normalize PostgreSQL deparse whitespace, optional public qualification, and
-- PostgreSQL 17 scalar-subquery aliases so equivalent policy text does not
-- reacquire locks during a retry.
BEGIN;
SET LOCAL lock_timeout = '30s';

DO $trusted_executor_policies$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.addresses') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.addresses USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.addresses_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.addresses_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.alert_rules') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.alert_rules USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.alert_triggers') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.alert_triggers USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w41_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w41_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w42_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w42_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w43_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w43_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w44_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w44_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2026_w52_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2026_w52_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2026_w53_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2026_w53_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2027_w01_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2027_w01_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2027_w02_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2027_w02_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_gateway_rate_limits') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_gateway_rate_limits USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_gateway_requests') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_gateway_requests USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_route_packs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_route_packs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.api_routes') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_routes USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2026_12_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2026_12_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_01_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_01_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_02_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_02_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_03_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_03_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.automation_asset_install_bindings') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_install_bindings USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.automation_asset_install_variables') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_install_variables USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.automation_asset_installs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_installs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.automation_asset_listing_versions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_listing_versions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.automation_asset_listings') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_listings USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.automation_asset_reviews') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_reviews USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.bank_accounts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.bank_accounts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.bank_recon_matches') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.bank_recon_matches USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.basket_items') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.basket_items USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.basket_transitions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.basket_transitions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.baskets') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.baskets USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.billing_invoice_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoice_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.billing_invoice_lines') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoice_lines USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.billing_invoices') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoices USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.branch_capacity_windows') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.branch_capacity_windows USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.branch_coverage_windows') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.branch_coverage_windows USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.branch_memberships') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.branch_memberships USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.branch_zones') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.branch_zones USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.branches') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.branches USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.canonical_cities') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.canonical_cities USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.canonical_districts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.canonical_districts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.capability_grant_requests') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.capability_grant_requests USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.circuit_breaker_state') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.circuit_breaker_state USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.clients') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.clients USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.commercial_agreement_terms') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.commercial_agreement_terms USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.commercial_agreements') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.commercial_agreements USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.comms_attempts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.comms_attempts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.decision_log') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2025_10_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2025_10_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2026_12_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2026_12_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_01_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_01_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_02_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_02_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_03_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_03_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.domain_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.domain_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.driver_compliance_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.driver_compliance_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.driver_documents') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.driver_documents USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.driver_hours_of_service') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.driver_hours_of_service USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.driver_profiles') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.driver_profiles USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.feedback_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.feedback_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.field_mappings') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.field_mappings USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.finance_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.finance_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.geocodes') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.geocodes USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.geocoding_attempts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.geocoding_attempts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.handling_units') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.handling_units USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.import_jobs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.import_jobs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.intake_auth_rejections') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.intake_auth_rejections USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.integration_connections') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.integration_connections USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.integration_plugin_approval_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_approval_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.integration_plugin_bindings') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_bindings USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.integration_plugin_validation_runs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_validation_runs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.integration_plugin_versions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_versions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.integration_plugins') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugins USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.kpi_definitions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.kpi_definitions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.kpi_rollups_daily') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.kpi_rollups_daily USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_artifacts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_artifacts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_design_tokens') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_design_tokens USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_design_tokens_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_design_tokens_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_jobs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_jobs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_sections') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_sections USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_sections_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_sections_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_template_specs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_template_specs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_template_validation') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_template_validation USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_template_validation_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_template_validation_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.label_versions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.label_versions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.labels') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.labels USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.logistics_migration_items') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_items USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.logistics_migration_profiles') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_profiles USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.logistics_migration_requests') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_requests USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.logistics_migration_sources') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_sources USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.lookup_definitions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.lookup_definitions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.lookup_values') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.lookup_values USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.manual_review_tasks') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.manual_review_tasks USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.mapping_configs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.mapping_configs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.mapping_operation_reports') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.mapping_operation_reports USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketing_demo_requests') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketing_demo_requests USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_availability_windows') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_availability_windows USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_awards') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_awards USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_contracts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_contracts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_disputes') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_disputes USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_offers') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_offers USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_participant_profiles') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_participant_profiles USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_participant_requests') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_participant_requests USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_reputation_snapshots') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_reputation_snapshots USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_requests') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_requests USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_verification_records') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_verification_records USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.marketplace_work_packages') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_work_packages USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.mis_sort_exceptions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.mis_sort_exceptions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.operation_handlers') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.operation_handlers USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.operation_templates') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.operation_templates USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.ops_alerts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.ops_alerts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.ops_sessions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.ops_sessions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.organizations') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.organizations USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.outbound_calls') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.outbound_calls USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.planning_os_execution_cards') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.planning_os_execution_cards USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.planning_os_project_items') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.planning_os_project_items USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.provider_auth_configs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.provider_auth_configs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.provider_health_logs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.provider_health_logs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.providers') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.providers USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.rbac_role_permissions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_permissions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.rbac_role_template_permissions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_template_permissions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.rbac_role_templates') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_templates USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.rbac_roles') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.rbac_roles USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.rbac_user_role_assignments') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.rbac_user_role_assignments USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.recipients') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.recipients USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.route_plan_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.route_plan_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.route_plans') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.route_plans USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.route_run_assignment_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.route_run_assignment_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.route_run_assignments') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.route_run_assignments USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.route_runs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.route_runs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.route_stop_reassignment_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.route_stop_reassignment_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.route_stops') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.route_stops USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.scan_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.scan_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.schema_registry') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.schema_registry USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.scope_projection_contracts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.scope_projection_contracts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.scope_type_registry') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.scope_type_registry USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.senders') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.senders USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.service_levels') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.service_levels USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.service_offerings') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.service_offerings USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settings_category_registry') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_category_registry USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2026_12_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2026_12_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_01_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_01_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_02_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_02_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_03_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_03_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settlement_batch_finance_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settlement_batch_finance_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settlement_batches') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settlement_batches USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.settlement_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settlement_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.shipment_actions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.shipment_actions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.shipment_boxes') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.shipment_boxes USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.shipment_reference_numbers') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.shipment_reference_numbers USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.shipments') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.shipments USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.shipments_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.shipments_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.subscriptions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.subscriptions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.support_case_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.support_case_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.support_cases') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.support_cases USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.support_messages') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.support_messages USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.support_user_roster_policy') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.support_user_roster_policy USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.tabular_import_runs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.tabular_import_runs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.task_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.task_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.task_types') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.task_types USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.tasks') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.tasks USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.tenant_signup_requests') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.tenant_signup_requests USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.ui_event_log') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.ui_event_log USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.user_devices') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.user_devices USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.users') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.users USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.vehicle_assignments') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_assignments USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.vehicle_documents') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_documents USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.vehicle_events') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_events USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.vehicle_maintenance_windows') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_maintenance_windows USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.vehicle_types') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_types USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.vehicles') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.vehicles USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.warehouse_transfer_items') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.warehouse_transfer_items USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.warehouse_transfers') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.warehouse_transfers USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.wave_catalog') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.wave_catalog USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_inbox') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_inbox USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_inbox_replays') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_inbox_replays USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w41_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w41_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w42_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w42_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w43_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w43_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w44_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w44_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2026_w52_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2026_w52_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2026_w53_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2026_w53_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2027_w01_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2027_w01_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2027_w02_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2027_w02_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_p0') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_p0 USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_rules') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_rules USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.webhook_sources') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_sources USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_binding_dispatches') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_dispatches USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_binding_registry') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_registry USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_binding_stage_registry') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_stage_registry USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_run_steps') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_run_steps USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_run_triggers') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_run_triggers USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_runs') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_runs USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_schedule_triggers') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_schedule_triggers USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_template_revisions') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_template_revisions USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_template_steps') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_template_steps USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_templates') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_templates USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.workflow_trigger_fires') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.workflow_trigger_fires USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.zone_districts') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.zone_districts USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.zone_override_requests') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.zone_override_requests USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

  IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('public.zones') AND polname = 'ui_rpc_executor_trusted' AND regexp_replace(regexp_replace(regexp_replace(pg_get_expr(polqual, polrelid), 'public\.', '', 'g'), '\( SELECT (\w+\([^()]*\)) AS \w+\)', '(SELECT \1)', 'g'), '\s+', '', 'g') IS DISTINCT FROM '((SELECTis_platform_user())OR(SELECTui_rpc_request_is_service_v1()))') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.zones USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;

END;
$trusted_executor_policies$;

-- The rewritten trusted policies and the planned mutation tables require these
-- existing, separately owned helper entrypoints. Grant only the reviewed static
-- dependencies. The sealed receipt below rejects any additional plan drift.
GRANT EXECUTE ON FUNCTION public.ui_rpc_request_is_service_v1() TO ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.audit_capture_row_change() TO ui_rpc_executor;

-- The policy rewrite adds exactly the service-claim helper dependency to the
-- sealed marketplace privilege receipt. Validate the predecessor seal and reject
-- any unreviewed plan drift before extending the receipt.
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  current_plan jsonb;
  added jsonb;
  removed jsonb;
  expected_after jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Trusted executor receipt extension requires the existing receipt owner' USING ERRCODE = '42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(entry) INTO current_plan
  FROM (SELECT to_jsonb(p) AS entry FROM public.ui_rpc_executor_privilege_plan_v1() AS p
        ORDER BY p.object_kind, p.object_id, p.privilege, p.column_name) ordered;
  SELECT COALESCE(jsonb_agg(entry), '[]'::jsonb) INTO added
  FROM (SELECT entry FROM jsonb_array_elements(current_plan) AS plan(entry)
        WHERE NOT prior_after @> jsonb_build_array(entry)
        ORDER BY entry->>'object_kind', (entry->>'object_id')::oid, entry->>'privilege', entry->>'column_name') ordered;
  SELECT COALESCE(jsonb_agg(entry), '[]'::jsonb) INTO removed
  FROM (SELECT entry FROM jsonb_array_elements(prior_after) AS plan(entry)
        WHERE NOT current_plan @> jsonb_build_array(entry)
        ORDER BY entry->>'object_kind', (entry->>'object_id')::oid, entry->>'privilege', entry->>'column_name') ordered;
  IF jsonb_array_length(removed) <> 0
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(added) entry
       WHERE entry->>'object_kind' <> 'function'
          OR entry->>'privilege' <> 'EXECUTE'
          OR entry->>'column_name' IS NOT NULL
          OR NOT EXISTS (
            SELECT 1
            FROM pg_proc AS candidate
            JOIN pg_namespace AS candidate_schema ON candidate_schema.oid = candidate.pronamespace
            WHERE candidate.oid = (entry->>'object_id')::oid
              AND candidate_schema.nspname = 'public'
              AND candidate.proname IN ('ui_rpc_request_is_service_v1', 'audit_capture_row_change')
              AND pg_get_function_identity_arguments(candidate.oid) = ''
          )
     ) THEN
    RAISE EXCEPTION 'Unexpected executor plan after trusted policy rewrite: added %, removed %', added, removed;
  END IF;
  IF jsonb_array_length(added) > 0 THEN
    SELECT jsonb_agg(entry) INTO expected_after
    FROM (SELECT entry FROM jsonb_array_elements(prior_after || added) AS plan(entry)
          ORDER BY entry->>'object_kind', (entry->>'object_id')::oid, entry->>'privilege', entry->>'column_name') ordered;
    IF current_plan IS DISTINCT FROM expected_after THEN
      RAISE EXCEPTION 'Unexpected executor plan ordering after trusted policy rewrite';
    END IF;


    INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
      'trusted_executor_policy_extension_v1',
      jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before,
        'plan_after', prior_after, 'added', added)
    );
    UPDATE public.marketplace_review_readback_state_v1 SET value = (
      SELECT jsonb_agg(entry)
      FROM (SELECT entry FROM jsonb_array_elements(value || added) AS plan(entry)
            ORDER BY entry->>'object_kind', (entry->>'object_id')::oid, entry->>'privilege', entry->>'column_name') ordered
    ) WHERE key IN ('plan_before', 'plan_after');
    SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')),'hex')
      INTO digest FROM public.marketplace_review_readback_state_v1;
    EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
      'marketplace_review_readback_state_v1:sha256:' || digest);
  END IF;
END;
$receipt$;

COMMIT;
