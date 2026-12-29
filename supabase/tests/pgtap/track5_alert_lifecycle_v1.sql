-- pgTAP: Track 5 OBS-06/OBS-09 alert lifecycle contracts.
SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
SELECT plan(11);
SELECT has_table('public', 'alert_silences', 'alert silences table exists');
SELECT has_table('public', 'alert_maintenance_windows', 'maintenance suppression table exists');
SELECT has_table('public', 'alert_escalation_policies', 'escalation policies table exists');
SELECT has_table('public', 'alert_delivery_events', 'delivery events table exists');
SELECT has_table('public', 'incidents', 'incidents aggregate source exists');
SELECT has_table('public', 'incident_timeline', 'incident timeline table exists');
SELECT has_table('public', 'postmortems', 'postmortem workflow table exists');
SELECT has_view('public', 'v_alert_delivery_slo', 'delivery SLO projection exists');
SELECT has_view('public', 'v_alert_delivery_dead_letter', 'dead-letter projection exists');
SELECT has_view('public', 'v_incident_aggregate', 'incident aggregate projection exists');
SELECT has_function('public', 'alert_is_suppressed_v1', ARRAY['uuid', 'jsonb', 'timestamp with time zone'], 'suppression resolver is available');
SELECT * FROM finish();
ROLLBACK;
