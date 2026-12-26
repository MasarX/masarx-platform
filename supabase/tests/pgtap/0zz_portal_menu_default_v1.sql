BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(6);

CREATE TEMP TABLE portal_items AS
SELECT section.value ->> 'id' AS section_id, item.value AS item
  FROM jsonb_array_elements(public.resolve_settings_merged('ui_navigation', 'global', NULL::uuid) #> '{apps,portal,sections}') AS section(value)
 CROSS JOIN LATERAL jsonb_array_elements(section.value -> 'items') AS item(value);

SELECT results_eq(
  $$SELECT section_id, string_agg(item ->> 'label', ', ' ORDER BY ctid) FROM portal_items
     WHERE item -> 'menu_scopes' IS DISTINCT FROM '[]'::jsonb GROUP BY section_id ORDER BY min(ctid)$$,
  $$VALUES
    ('home', 'Home'),
    ('shipments', 'Shipments, Track, Labels, Money'),
    ('operations', 'Routes, Exceptions, Pickups, Delivery changes, Transfers'),
    ('marketplace', 'Requests, Provider work, Contracts, Settlements, Work packages, Private pools, Network'),
    ('workflows', 'Reviews, Runs, Templates'),
    ('settings', 'Access, Setup, Mapping, Label designer'),
    ('support', 'Support, Support requests, What’s new')$$,
  'the default Portal menu holds short groups with plain names'
);
SELECT results_eq(
  $$SELECT item ->> 'id' FROM portal_items
     WHERE item ? 'menu_scopes' AND item -> 'menu_scopes' <> '[]'::jsonb AND NOT item -> 'menu_scopes' ? 'sender' ORDER BY 1$$,
  $$VALUES ('portal-customer-shipment-changes'), ('portal-label-designer'), ('portal-pickup-requests')$$,
  'staff tools a sender could technically open stay out of the sender menu'
);
SELECT is_empty(
  $$SELECT item ->> 'id' FROM portal_items GROUP BY 1 HAVING count(*) > 1$$,
  'item ids are unique'
);
SELECT is_empty(
  $$SELECT item ->> 'id' FROM portal_items WHERE COALESCE(item ->> 'label_ar', '') = '' OR item ->> 'href' NOT LIKE '/portal%'$$,
  'every item has an Arabic label and a Portal address'
);
SELECT is_empty(
  $$SELECT item ->> 'id' FROM portal_items WHERE item ->> 'capability' IS NULL AND item ->> 'id' NOT IN ('portal-home', 'portal-access', 'portal-commands', 'portal-help', 'portal-releases')$$,
  'every other item names the capability its page needs'
);
SELECT ok(
  (SELECT count(*) FROM portal_items WHERE item -> 'menu_scopes' = '[]'::jsonb) > 20,
  'pages that left the menu stay in the setting for search'
);

SELECT * FROM finish();
ROLLBACK;
