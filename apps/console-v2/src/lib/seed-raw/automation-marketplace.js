// automation-marketplace.js: demo rows for the automation marketplace.
// Shapes follow supabase/migrations/20261019023000_automation_marketplace_registry_v1.sql. All names are made up.

const TENANT = 'org_rashed';

const manifest = (title, summary, variables, connections) => ({
  display: { title, summary },
  docs: {},
  variable_schema: { keys: variables },
  connection_requirements: { bindings: connections },
  dependency_requirements: { required_assets: [] },
  capability_requirements: [],
  install_constraints: { allowed_scope_placeholders: [], allowed_target_scope_types: ['tenant', 'client'] },
  egress_profile: {},
  compatibility: {},
  artifact_hash: 'demo',
});

const listing = (id, asset_kind, title, summary, visibility, publication_status, latest, at) => ({
  id, organization_id: TENANT, owner_scope_type: 'tenant', owner_scope_id: TENANT, asset_kind, title, summary,
  visibility, publication_status, latest_listing_version_id: latest, metadata: {}, created_at: at, updated_at: at,
});

const ALERT_TITLE = 'Late delivery alert';
const ALERT_SUMMARY = 'Tells the client when a shipment passes its promised time.';
const RETURNS_TITLE = 'Returns sync';
const RETURNS_SUMMARY = 'Sends approved returns to the store system.';

export const automation_asset_listings = [
  listing('aal_late_alert', 'workflow_template', ALERT_TITLE, ALERT_SUMMARY, 'tenant_shared', 'approved', 'aalv_late_alert_2', '2026-10-12T09:00:00Z'),
  listing('aal_returns_sync', 'integration_plugin', RETURNS_TITLE, RETURNS_SUMMARY, 'marketplace_public', 'submitted', 'aalv_returns_sync_1', '2026-10-15T11:30:00Z'),
  listing('aal_pickup_note', 'workflow_template', 'Pickup reminder', 'Reminds the sender before the pickup window opens.', 'private', 'draft', 'aalv_pickup_note_1', '2026-10-16T07:45:00Z'),
];

const version = (id, listing_id, no, asset_kind, visibility, publication_status, source, content, at, overview) => ({
  id, listing_id, organization_id: TENANT, asset_kind, listing_version_no: no, visibility, publication_status,
  source_snapshot_type: asset_kind === 'workflow_template' ? 'workflow_template_revision' : 'integration_plugin_version',
  source_snapshot_id: source, manifest: content, docs: { summary: overview }, compatibility: {}, egress_profile: {},
  approved_at: publication_status === 'approved' ? at : null, submitted_at: publication_status === 'submitted' ? at : null,
  created_at: at, updated_at: at,
});

const STORE = [{ key: 'store', auth_types: ['api_key', 'bearer_token'] }];

export const automation_asset_listing_versions = [
  version('aalv_late_alert_1', 'aal_late_alert', 1, 'workflow_template', 'tenant_shared', 'approved', 'tpl_intake_exampleparcel',
    manifest(ALERT_TITLE, ALERT_SUMMARY, ['delay_minutes'], []), '2026-09-20T08:00:00Z', 'Choose how many minutes late a shipment may be before the client is told.'),
  version('aalv_late_alert_2', 'aal_late_alert', 2, 'workflow_template', 'tenant_shared', 'approved', 'tpl_intake_exampleparcel',
    manifest(ALERT_TITLE, ALERT_SUMMARY, ['delay_minutes', 'reply_address'], STORE), '2026-10-12T09:00:00Z', 'Choose how many minutes late a shipment may be before the client is told.'),
  version('aalv_returns_sync_1', 'aal_returns_sync', 1, 'integration_plugin', 'marketplace_public', 'submitted', 'plgv_examplemarket_341',
    manifest(RETURNS_TITLE, RETURNS_SUMMARY, [], STORE), '2026-10-15T11:30:00Z', 'Connect the store account, then switch it on.'),
  version('aalv_pickup_note_1', 'aal_pickup_note', 1, 'workflow_template', 'private', 'draft', 'tpl_intake_exampleparcel',
    manifest('Pickup reminder', 'Reminds the sender before the pickup window opens.', [], []), '2026-10-16T07:45:00Z', ''),
];

export const automation_asset_reviews = [
  {
    id: 'aar_returns_sync', listing_version_id: 'aalv_returns_sync_1', organization_id: TENANT, review_status: 'pending',
    submission_notes: 'First public version.', decision_notes: null, reviewer_user_id: null, automated_checks: {}, evidence: {},
    created_at: '2026-10-15T11:30:00Z', reviewed_at: null, updated_at: '2026-10-15T11:30:00Z',
  },
];

export const automation_asset_installs = [
  {
    id: 'aai_late_alert', listing_id: 'aal_late_alert', installed_from_listing_version_id: 'aalv_late_alert_1',
    current_listing_version_id: 'aalv_late_alert_1', organization_id: TENANT, asset_kind: 'workflow_template',
    target_scope_type: 'tenant', target_scope_id: TENANT, install_status: 'installed', installed_resource_type: 'workflow_template',
    installed_resource_id: 'tpl_intake_exampleparcel', forked_at: null, upgrade_available: true,
    metadata: { activation_result: { activated: true } }, created_at: '2026-09-22T10:00:00Z', updated_at: '2026-09-22T10:00:00Z',
    installed_at: '2026-09-22T10:00:00Z',
  },
];

export const automation_asset_install_variables = [
  { id: 'aiv_delay', install_id: 'aai_late_alert', variable_key: 'delay_minutes', value: '30', created_at: '2026-09-22T10:00:00Z', updated_at: '2026-09-22T10:00:00Z' },
];

export const automation_asset_install_bindings = [];

export const integration_connections = [
  {
    id: 'icn_store', organization_id: TENANT, owner_scope_type: 'tenant', owner_scope_id: TENANT, provider_id: null,
    provider_key: 'example_store', name: 'Example store', auth_type: 'api_key', status: 'ready', secret_storage_mode: 'vault',
    credential_generation: 1, last_tested_credential_generation: 1, runtime_auth_config_id: null, config: {}, oauth_metadata: {},
    metadata: {}, expires_at: null, last_tested_at: '2026-10-10T08:00:00Z', last_used_at: null, last_rotated_at: '2026-10-01T08:00:00Z',
    revoked_at: null, created_at: '2026-10-01T08:00:00Z', updated_at: '2026-10-10T08:00:00Z',
  },
  {
    id: 'icn_mail', organization_id: TENANT, owner_scope_type: 'tenant', owner_scope_id: TENANT, provider_id: null,
    provider_key: 'example_mail', name: 'Example mail', auth_type: 'oauth2_authorization_code_pkce', status: 'draft',
    secret_storage_mode: 'vault', credential_generation: 0, last_tested_credential_generation: null, runtime_auth_config_id: null,
    config: {}, oauth_metadata: {}, metadata: {}, expires_at: null, last_tested_at: null, last_used_at: null, last_rotated_at: null,
    revoked_at: null, created_at: '2026-10-14T08:00:00Z', updated_at: '2026-10-14T08:00:00Z',
  },
];
