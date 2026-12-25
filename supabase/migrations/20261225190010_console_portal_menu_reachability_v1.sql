-- Every Console page is in the menu, every menu item opens a page, and each item names the capability its page
-- checks. The Portal menu gains Money, Support requests and Cash on delivery.
--
-- Console, added: Amend and cancel, Tracking map, Exceptions, Workflows with the same steps, Reporting, Traces,
--   UI events and All records. (/insights/telemetry only forwards to UI events, so it has no item of its own.)
-- Console, removed: Planning OS; there is no such page.
-- Console, capability corrected, only where an item still names the old one:
--   Mobile policies and Auth email policy: settings.write (held by no role) -> settings.read
--   Geocoding: addresses.read -> network.read. Domain events and Settings resolutions -> observability.read.
-- Portal, added: Money (client_statements.read) and Support requests (support.read) for client and sender users;
--   staff find them through search. Cash on delivery (cod.read) is found through search only, because clients see
--   their cash under Money.
--
-- This applies to the global menu and to every tenant, client and sender copy. Everything else in a copy
-- stays: order, names, removed items and addresses. An item is added only when the copy has no item with its
-- address. Earlier releases skip items they have no page for.
--
-- No table, function, policy, grant or capability changes.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

DO $menu$
DECLARE
  v_dead CONSTANT text[] := ARRAY['/platform/planning-os'];
  -- Pages about the platform itself. Their lists refuse everybody else.
  v_platform_only CONSTANT text[] := ARRAY['/platform/auth-email', '/platform/release-proof'];
  -- address, capability named until now, capability the page checks
  v_corrected CONSTANT jsonb := $json${
    "/platform/mobile-policy": ["settings.write", "settings.read"],
    "/platform/auth-email": ["settings.write", "settings.read"],
    "/network/geocoding": ["addresses.read", "network.read"],
    "/console/observability/domain-events": ["requests.read", "observability.read"],
    "/console/resources/settings_resolution_log": ["settings.read", "observability.read"]
  }$json$::jsonb;
  -- `after` names the item the new one follows. Where a copy lacks it, the item closes its section.
  v_added CONSTANT jsonb := $json$[
    {"app": "console", "section": {"id": "operations", "label": "Operations", "label_ar": "العمليات"}, "after": "shipments",
     "item": {"id": "operate-amend-cancel", "key": "amend-cancel", "href": "/operate/amend-cancel", "route": "/operate/amend-cancel", "icon": "edit", "label": "Amend & cancel", "label_ar": "التعديل والإلغاء", "capability": "shipments.write"}},
    {"app": "console", "section": {"id": "operations", "label": "Operations", "label_ar": "العمليات"}, "after": "operate-amend-cancel",
     "item": {"id": "operate-tracking-map", "key": "tracking-map", "href": "/operate/tracking-map", "route": "/operate/tracking-map", "icon": "pin", "label": "Tracking map", "label_ar": "خريطة التتبّع", "capability": "shipments.read"}},
    {"app": "console", "section": {"id": "operations", "label": "Operations", "label_ar": "العمليات"}, "after": "operate-tracking-map",
     "item": {"id": "operate-exceptions", "key": "exceptions", "href": "/operate/exceptions", "route": "/operate/exceptions", "icon": "alert", "label": "Exceptions", "label_ar": "الاستثناءات", "capability": "tasks.read"}},
    {"app": "console", "section": {"id": "workflows", "label": "Workflows", "label_ar": "سير العمل"}, "after": "wf-bindings",
     "item": {"id": "wf-overlaps", "key": "wf-overlaps", "href": "/workflows/overlaps", "route": "/workflows/overlaps", "icon": "layers", "label": "Workflows with the same steps", "label_ar": "مسارات عمل بالخطوات نفسها", "capability": "workflows.read"}},
    {"app": "console", "section": {"id": "observability", "label": "Observability", "label_ar": "المراقبة"}, "after": null,
     "item": {"id": "insights-reporting", "key": "reporting", "href": "/insights/reporting", "route": "/insights/reporting", "icon": "dashboard", "label": "Reporting", "label_ar": "التقارير", "capability": "insights.read"}},
    {"app": "console", "section": {"id": "observability", "label": "Observability", "label_ar": "المراقبة"}, "after": null,
     "item": {"id": "insights-traces", "key": "traces", "href": "/insights/traces", "route": "/insights/traces", "icon": "trace_tree", "label": "Traces", "label_ar": "التتبّعات", "capability": "observability.read"}},
    {"app": "console", "section": {"id": "observability", "label": "Observability", "label_ar": "المراقبة"}, "after": null,
     "item": {"id": "insights-ui-events", "key": "ui-events", "href": "/insights/ui-events", "route": "/insights/ui-events", "icon": "eye", "label": "UI events", "label_ar": "أحداث الواجهة", "capability": "observability.read"}},
    {"app": "console", "section": {"id": "platform", "label": "Platform", "label_ar": "المنصة"}, "after": null,
     "item": {"id": "platform-records", "key": "records", "href": "/platform/records", "route": "/platform/records", "icon": "database", "label": "All records", "label_ar": "كل السجلات", "capability": "settings.read"}},
    {"app": "portal", "section": {"id": "shipments", "label": "Shipments", "label_ar": "الشحنات"}, "after": "portal-labels",
     "item": {"id": "portal-cash-on-delivery", "href": "/portal/resources/cod_entries", "icon": "wallet", "label": "Cash on delivery", "label_ar": "الدفع عند الاستلام", "resource": "cod_entries", "capability": "cod.read", "menu_scopes": []}},
    {"app": "portal", "section": {"id": "shipments", "label": "Shipments", "label_ar": "الشحنات"}, "after": "portal-labels",
     "item": {"id": "portal-money", "href": "/portal/money", "icon": "wallet", "label": "Money", "label_ar": "الماليات", "capability": "client_statements.read", "menu_scopes": ["sender", "client"]}},
    {"app": "portal", "section": {"id": "support", "label": "Support", "label_ar": "الدعم"}, "after": "portal-help",
     "item": {"id": "portal-support-requests", "href": "/portal/help/requests", "icon": "inbox", "label": "Support requests", "label_ar": "طلبات الدعم", "capability": "support.read", "menu_scopes": ["sender", "client"]}}
  ]$json$::jsonb;
  v_row record;
  v_new record;
  v_value jsonb;
  v_sections jsonb;
  v_items jsonb;
  v_section_at int;
  v_item_at int;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation'
     ORDER BY s.scope_type, s.scope_id
  LOOP
    v_value := v_row.value;

    IF jsonb_typeof(v_value#>'{apps,console,sections}') = 'array' THEN
      SELECT COALESCE(jsonb_agg(
        CASE WHEN jsonb_typeof(section->'items') = 'array' THEN jsonb_set(section, '{items}', COALESCE((
          SELECT jsonb_agg(
            CASE WHEN item->>'capability' = v_corrected#>>ARRAY[COALESCE(item->>'route', item->>'href'), '0']
              THEN jsonb_set(item, '{capability}', v_corrected#>ARRAY[COALESCE(item->>'route', item->>'href'), '1'])
              ELSE item END
            || CASE WHEN COALESCE(item->>'route', item->>'href') = ANY (v_platform_only)
              THEN '{"required_scope_type": "platform"}'::jsonb ELSE '{}'::jsonb END ORDER BY item_no)
          FROM jsonb_array_elements(section->'items') WITH ORDINALITY AS i(item, item_no)
          WHERE COALESCE(item->>'route', item->>'href', '') <> ALL (v_dead)
        ), '[]'::jsonb)) ELSE section END ORDER BY section_no), '[]'::jsonb)
        INTO v_sections
        FROM jsonb_array_elements(v_value#>'{apps,console,sections}') WITH ORDINALITY AS s(section, section_no);
      v_value := jsonb_set(v_value, '{apps,console,sections}', v_sections);
    END IF;

    FOR v_new IN
      SELECT entry->>'app' AS app, entry->'section' AS section, entry->>'after' AS after, entry->'item' AS item
        FROM jsonb_array_elements(v_added) WITH ORDINALITY AS a(entry, position)
       ORDER BY position
    LOOP
      v_sections := v_value#>ARRAY['apps', v_new.app, 'sections'];
      -- A copy without a menu for this app shows the menu above it.
      CONTINUE WHEN jsonb_typeof(v_sections) IS DISTINCT FROM 'array' OR jsonb_array_length(v_sections) = 0
        OR EXISTS (
          SELECT 1 FROM jsonb_path_query(v_sections, 'lax $[*].**') AS node
          WHERE jsonb_typeof(node) = 'object' AND v_new.item->>'href' IN (node->>'route', node->>'href'));

      SELECT min(section_no)::int - 1 INTO v_section_at
        FROM jsonb_array_elements(v_sections) WITH ORDINALITY AS s(section, section_no)
       WHERE section->>'id' = v_new.section->>'id' AND jsonb_typeof(section->'items') = 'array';
      IF v_section_at IS NULL THEN
        v_sections := v_sections || jsonb_build_array(v_new.section || jsonb_build_object('items', jsonb_build_array(v_new.item)));
      ELSE
        v_items := v_sections#>ARRAY[v_section_at::text, 'items'];
        SELECT min(item_no)::int - 1 INTO v_item_at
          FROM jsonb_array_elements(v_items) WITH ORDINALITY AS i(item, item_no)
         WHERE item->>'id' = v_new.after;
        v_sections := jsonb_set(v_sections, ARRAY[v_section_at::text, 'items'], CASE WHEN v_item_at IS NULL
          THEN v_items || jsonb_build_array(v_new.item)
          ELSE jsonb_insert(v_items, ARRAY[v_item_at::text], v_new.item, TRUE) END);
      END IF;
      v_value := jsonb_set(v_value, ARRAY['apps', v_new.app, 'sections'], v_sections);
    END LOOP;

    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1('ui_navigation', v_row.scope_type, v_row.scope_id, v_value,
        'migration:20261225190010_console_portal_menu_reachability_v1.sql', v_row.schema_version,
        'Put every Console page in the menu, drop the item without a page, add three Portal pages');
    END IF;
  END LOOP;
END;
$menu$;

DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_navigation:%';

COMMIT;
