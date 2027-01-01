// model.ts: what the All records pages know about one registry resource.
import { objectRecord } from '@/lib/data-source';
import { humanizeToken } from '@/lib/display-text';
import { resolveLegacyConsoleResourceRoute, type LegacyRedirectPath } from '@/lib/legacy-routes';
import { FIELD_NAMES, RESOURCE_NAMES_AR } from './words';

export type FieldType = 'text' | 'number' | 'date' | 'datetime' | 'boolean' | 'id' | 'json' | 'choice';

export interface RecordField {
  key: string;
  label: string;
  type: FieldType;
  lookup?: string;
  /** Answers the server's value list for this field, when the registry registers one. */
  filterKey?: string;
  searchable: boolean;
  edit?: { type: FieldType; capability?: string; reference?: NameSource };
}

export interface RecordResource {
  key: string;
  label: string;
  group: string;
  idKey: string;
  fields: RecordField[];
  sort: { key: string; dir: 'asc' | 'desc' } | null;
  capabilityRead?: string;
  capabilityWrite?: string;
  tenantField?: string;
  readScopes?: unknown;
  isShared: boolean;
  reorder: { orderKey: string; groupKey?: string; capability?: string } | null;
  ownScreen: LegacyRedirectPath | null;
}

/** Where the name behind an id is read. */
export interface NameSource {
  resource: string;
  names: readonly string[];
}

const PERSON: NameSource = { resource: 'users', names: ['full_name', 'display_name', 'email'] };
const NAME_SOURCES: ReadonlyArray<readonly [RegExp, NameSource]> = [
  [/(^|_)organization_id$/, { resource: 'organizations', names: ['name'] }],
  [/(^|_)branch_id$/, { resource: 'branches', names: ['name', 'code'] }],
  [/(^|_)client_id$/, { resource: 'clients', names: ['name'] }],
  [/(^|_)sender_id$/, { resource: 'senders', names: ['name'] }],
  [/(^|_)zone_id$/, { resource: 'zones', names: ['name', 'name_en'] }],
  [/(^|_)recipient_id$/, { resource: 'recipients', names: ['name', 'full_name'] }],
  [/(^|_)shipment_id$/, { resource: 'shipments', names: ['tracking_number'] }],
  [/(^|_)vehicle_id$/, { resource: 'vehicles', names: ['plate_number', 'plate', 'code'] }],
  [/(^|_)workflow_template_id$/, { resource: 'workflow_templates', names: ['name'] }],
  [/(^|_)transfer_id$/, { resource: 'warehouse_transfers', names: ['transfer_code'] }],
  [/(^|_)service_level_id$/, { resource: 'service_levels', names: ['name'] }],
  [/((^|_)user_id|_by|(^|_)assigned_to|(^|_)manager_id)$/, PERSON],
];

export const nameSource = (key: string): NameSource | undefined =>
  NAME_SOURCES.find(([pattern]) => pattern.test(key))?.[1];

/** Screens that already show a resource the legacy redirect map does not name. */
const OWN_SCREENS: ReadonlyArray<readonly [LegacyRedirectPath, readonly string[]]> = [
  ['/operate/shipments', ['shipment_directory']],
  ['/operate/dispatch', ['route_run_directory', 'route_run_assignments']],
  ['/operate/route-plans', ['route_plan_directory', 'wave_catalog']],
  ['/operate/fleet/drivers', ['driver_directory', 'driver_documents', 'driver_compliance_events']],
  [
    '/operate/fleet/vehicles',
    [
      'vehicle_directory',
      'vehicle_documents',
      'vehicle_events',
      'vehicle_assignments',
      'vehicle_maintenance_directory',
    ],
  ],
  ['/operate/fleet/driver-applications', ['driver_application_directory']],
  ['/network/branches', ['branch_summary', 'branch_memberships', 'branch_coverage_windows', 'branch_zones']],
  ['/network/zones', ['zone_summary', 'zone_override_requests']],
  ['/network/geocoding', ['geocodes', 'geocoding_attempts', 'canonical_cities', 'canonical_districts']],
  [
    '/network/marketplace',
    ['marketplace_requests', 'marketplace_offers', 'marketplace_awards', 'marketplace_contracts'],
  ],
  ['/network/participant-applications', ['marketplace_participant_requests']],
  ['/customers/clients', ['client_summary']],
  ['/customers/senders', ['sender_summary']],
  ['/customers/recipients', ['recipient_directory']],
  ['/catalog/service-offerings', ['service_level_directory']],
  ['/finance/cod', ['cod_entries']],
  ['/finance/settlements', ['settlement_batches', 'settlement_batch_summary']],
  ['/finance/bank-recon', ['bank_accounts', 'bank_recon_matches', 'finance_events_bank_statement']],
  ['/finance/ledger', ['finance_events_ledger']],
  ['/finance/disputes', ['marketplace_disputes', 'dispute_directory']],
  [
    '/finance/billing',
    [
      'billing_invoices',
      'billing_invoice_lines',
      'billing_invoice_events',
      'billing_invoice_directory',
      'subscriptions',
      'usage_events',
      'commercial_agreements',
      'commercial_agreement_terms',
    ],
  ],
  [
    '/workflows/templates',
    [
      'workflow_template_directory',
      'workflow_templates_console',
      'workflow_schedule_triggers',
      'workflow_run_triggers',
    ],
  ],
  ['/workflows/runs', ['workflow_run_directory']],
  ['/workflows/bindings', ['workflow_bindings', 'workflow_binding_directory']],
  ['/workflows/review-queue', ['tasks']],
  ['/integrations/catalog', ['integration_plugins', 'integration_plugin_directory']],
  ['/integrations/credentials', ['provider_auth_configs', 'integration_credential_directory']],
  [
    '/integrations/customer-migration',
    ['logistics_migration_sources', 'logistics_migration_profiles', 'logistics_migration_requests'],
  ],
  ['/integrations/health', ['provider_health_latest', 'provider_health_logs', 'circuit_breaker_dashboard']],
  ['/integrations/intake', ['webhook_inbox_directory']],
  ['/integrations/mapping', ['mapping_config_directory']],
  ['/integrations/sources', ['webhook_source_directory']],
  [
    '/insights/api-gateway',
    ['api_gateway_requests', 'api_gateway_observability', 'api_gateway_rate_limits_summary'],
  ],
  ['/insights/audit', ['audit_table_changes']],
  ['/insights/decisions', ['decision_log_directory']],
  ['/insights/domain-events', ['domain_events']],
  ['/insights/reporting', ['kpi_definitions', 'kpi_rollup_directory']],
  ['/insights/ui-events', ['ui_event_log', 'ui_event_log_directory']],
  [
    '/support/cases',
    ['support_cases', 'support_case_directory', 'support_messages', 'customer_shipment_changes'],
  ],
  [
    '/platform/access',
    [
      'rbac_roles',
      'rbac_role_summary',
      'rbac_role_permissions',
      'rbac_user_role_assignments',
      'rbac_role_templates',
      'capability_grant_requests',
    ],
  ],
  [
    '/platform/alerts',
    [
      'alert_rules',
      'alert_rule_directory',
      'alert_triggers',
      'ops_alerts',
      'alert_silences',
      'alert_maintenance_windows',
      'alert_escalation_policies',
      'alert_escalation_steps',
      'alert_delivery_slo',
      'alert_delivery_dead_letter',
      'incident_aggregate',
      'incident_timeline',
      'alert_incident_links',
      'postmortems',
    ],
  ],
  ['/platform/auth-email', ['auth_email_url_policy']],
  ['/platform/imports', ['import_jobs', 'import_job_directory', 'tabular_import_runs']],
  ['/platform/labels', ['label_versions', 'label_template_directory']],
  ['/platform/organizations', ['tenant_signup_request_summary']],
  ['/platform/release-proof', ['release_deploy_proof_governance']],
  ['/platform/users', ['user_directory']],
  ['/platform/warehouse', ['warehouse_transfer_summary', 'warehouse_checkpoint_scans']],
];
const OWN_SCREEN_BY_KEY = new Map(
  OWN_SCREENS.flatMap(([route, keys]) => keys.map((key) => [key, route] as const)),
);

export const ownScreen = (key: string): LegacyRedirectPath | null =>
  resolveLegacyConsoleResourceRoute(key) ?? OWN_SCREEN_BY_KEY.get(key) ?? null;

/** The menu section a resource without its own screen belongs to, from the area its read permission names. */
const GROUP_BY_PERMISSION: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'operate',
    /^(shipments|routes|route_plans|baskets|fleet|scan_events|warehouse|warehouse_transfers|handling_units|labels|label_design|kyc)$/,
  ],
  ['workflows', /^(workflows|workflow_runs|tasks|manual_review|requests)$/],
  ['network', /^(branches|zones|addresses|marketplace_.+)$/],
  ['customers', /^(clients|senders|recipients)$/],
  ['catalog', /^(lookups|service_offerings|agreements)$/],
  [
    'integrations',
    /^(integrations|integration_plugins|mappings|webhooks|api_routes|api_gateway|automation_marketplace|imports)$/,
  ],
  ['finance', /^(finance|billing|cod|settlements|disputes)$/],
  ['insights', /^(audit_log|insights|observability)$/],
  ['support', /^support$/],
];
export const GROUP_ORDER = [...GROUP_BY_PERMISSION.map(([group]) => group), 'platform'];

function groupOf(screen: string | null, capabilityRead?: string): string {
  const section = screen?.split('/')[1];
  if (section) return section;
  const area = capabilityRead?.split('.')[0] ?? '';
  return GROUP_BY_PERMISSION.find(([, pattern]) => pattern.test(area))?.[0] ?? 'platform';
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const objects = (value: unknown) => (Array.isArray(value) ? value.map(objectRecord) : []);

const JSON_KEY =
  /(^|_)(metadata|payload|config|configuration|settings|params|inputs?|outputs?|constraints|solution|coordinates|snapshot|definition|rules|context|json|pk|row_new|row_old|condition|headers|body|manifest|docs|dimensions)$/;
const NAME_KEYS = [
  'name',
  'full_name',
  'display_name',
  'title',
  'label',
  'transfer_code',
  'tracking_number',
  'barcode',
  'code',
  'event_type',
  'key',
  'slug',
  'email',
  'category',
];
const SEARCH_KEY =
  /(^|_)(name|title|label|code|number|barcode|slug|email|phone|reference|value|notes|description|city)$|^key$/;
const isStatusKey = (key: string) => /(^|_)(status|state)$/.test(key);

function fieldType(column: Record<string, unknown>, lookup: string | undefined): FieldType {
  const key = text(column.key);
  const render = (text(column.render_type) || text(column.format) || text(column.type)).toLowerCase();
  if (/json|object/.test(render)) return 'json';
  if (/bool/.test(render)) return 'boolean';
  if (/datetime|timestamp/.test(render)) return 'datetime';
  if (render === 'date') return /_at$/.test(key) ? 'datetime' : 'date';
  if (/number|currency|percent|money|^ms$/.test(render)) return 'number';
  if (/^(id|uuid|reference)$/.test(render) || /(^|_)id$/.test(key) || nameSource(key)) return 'id';
  if (lookup) return 'choice';
  if (/_at$/.test(key)) return 'datetime';
  if (/_date$/.test(key)) return 'date';
  if (/^(is|has)_/.test(key)) return 'boolean';
  return JSON_KEY.test(key) ? 'json' : 'text';
}

function buildField(
  resource: Record<string, unknown>,
  column: Record<string, unknown>,
  locale: string,
): RecordField {
  const key = text(column.key);
  const imported = objectRecord(column.import);
  const lookup =
    text(column.lookup) ||
    text(objectRecord(column.format_options).lookup_category) ||
    text(objectRecord(imported.lookup).category) ||
    undefined;
  const type = fieldType(column, lookup);
  const words = FIELD_NAMES[key];
  const stored = text(column.label) || text(objectRecord(resource.column_labels)[key]);
  const isGenerated = !stored || stored.toLowerCase() === key.replace(/_/g, ' ');
  const english = (isGenerated ? words?.[0] : stored) || stored || humanizeToken(key);
  const label =
    locale === 'ar'
      ? text(column.label_ar) || text(objectRecord(resource.column_labels_ar)[key]) || words?.[1] || english
      : english;
  const filter = objects(resource.filters).find((entry) => (text(entry.column) || entry.key) === key);
  const resolver = text(filter?.resolver);
  const field: RecordField = {
    key,
    label,
    type,
    lookup,
    filterKey: text(filter?.key) || undefined,
    searchable: Boolean(filter) && !resolver && type === 'text' && SEARCH_KEY.test(key),
  };

  const scopeColumns = Object.values(objectRecord(resource.scope_columns));
  const canEdit =
    ['inline', 'modal', 'form'].includes(text(column.edit_mode).toLowerCase()) &&
    key !== (text(resource.id_column) || 'id') &&
    // Moving a record to another organization is not an edit.
    !scopeColumns.includes(key);
  if (canEdit) {
    const reference = objectRecord(imported.reference);
    const source = text(reference.resource)
      ? {
          resource: text(reference.resource),
          names: [text(reference.label_column), 'name', 'full_name', 'title'].filter(Boolean),
        }
      : nameSource(key);
    const wanted = text(column.edit_type).toLowerCase();
    const editType: FieldType =
      type === 'id' || type === 'json' || type === 'choice'
        ? type
        : /bool/.test(wanted)
          ? 'boolean'
          : /datetime/.test(wanted)
            ? 'datetime'
            : wanted === 'date'
              ? 'date'
              : /number/.test(wanted)
                ? 'number'
                : type;
    // An id with no list to pick from would mean typing a code by hand.
    if (editType !== 'id' || source) {
      field.edit = {
        type: editType,
        capability: text(column.edit_permission) || undefined,
        reference: editType === 'id' ? source : undefined,
      };
    }
  }
  return field;
}

/** Name first, then status, then words and names, then dates; ids no one can read and raw data last. */
function fieldRank(field: RecordField, nameKey: string | undefined): number {
  if (field.key === nameKey) return 0;
  if (isStatusKey(field.key)) return 1;
  if (field.type === 'json') return 6;
  if (field.type === 'id') return nameSource(field.key) ? 3 : 5;
  return field.type === 'date' || field.type === 'datetime' ? 4 : 2;
}

export function readResource(registry: unknown, key: string, locale: string): RecordResource | null {
  const all = objectRecord(registry);
  if (!Object.hasOwn(all, key)) return null;
  const entry = objectRecord(all[key]);
  const idKey = text(entry.id_column) || 'id';
  const columns = objects(entry.columns).filter((column) => text(column.key));
  const known = new Set(columns.map((column) => text(column.key)));
  const selected = (Array.isArray(entry.select) ? entry.select : [])
    .map(text)
    .filter((name) => name && !known.has(name));
  const fields = [...columns, ...selected.map((name) => ({ key: name }))]
    .map((column) => buildField(entry, column, locale))
    .filter((field) => field.key !== idKey);
  const nameKey = NAME_KEYS.find((name) =>
    fields.some((field) => field.key === name && field.type !== 'json'),
  );
  fields.sort((a, b) => fieldRank(a, nameKey) - fieldRank(b, nameKey));

  const label = text(entry.label) || humanizeToken(key);
  const defaultSort = objectRecord(entry.default_sort);
  const reorder = objectRecord(entry.reorder);
  const capabilityRead = text(entry.capability_read) || undefined;
  const capabilityWrite = text(entry.capability_write) || capabilityRead;
  const screen = ownScreen(key);
  return {
    key,
    label: locale === 'ar' ? text(entry.label_ar) || RESOURCE_NAMES_AR[key] || label : label,
    group: groupOf(screen, capabilityRead),
    idKey,
    // The server refuses changes to anything that is not a table, and every `api.` relation is a view.
    fields: text(entry.relation).startsWith('api.')
      ? fields.map((field) => ({ ...field, edit: undefined }))
      : fields,
    sort: text(defaultSort.column)
      ? { key: text(defaultSort.column), dir: defaultSort.direction === 'asc' ? 'asc' : 'desc' }
      : null,
    capabilityRead,
    capabilityWrite,
    tenantField: tenantField(entry),
    readScopes: entry.read_scope_types,
    isShared: entry.scope === 'global',
    reorder: text(reorder.order_column)
      ? {
          orderKey: text(reorder.order_column),
          groupKey: text(reorder.group_column) || undefined,
          capability: text(reorder.capability) || capabilityWrite,
        }
      : null,
    ownScreen: screen,
  };
}

/** The organization column, when the list can be narrowed by it. */
function tenantField(entry: Record<string, unknown>): string | undefined {
  const column = text(objectRecord(entry.scope_columns).tenant);
  if (!column) return undefined;
  const readable = [
    ...(Array.isArray(entry.select) ? entry.select : []),
    ...objects(entry.columns).map((value) => value.key),
    ...objects(entry.filters).map((value) => value.key),
  ];
  return readable.includes(column) ? column : undefined;
}

export interface Reader {
  scopeType: string;
  hasCapability: (capability?: string | null) => boolean;
}

export function canRead(resource: RecordResource, reader: Reader): boolean {
  const scopes = resource.readScopes;
  if (scopes !== undefined && !(Array.isArray(scopes) && scopes.includes(reader.scopeType))) return false;
  return reader.hasCapability(resource.capabilityRead ?? null);
}

/** The fields the server would let this person change. A shared catalog is changed by platform staff only. */
export function editableFields(resource: RecordResource, reader: Reader): RecordField[] {
  if (resource.isShared && reader.scopeType !== 'platform') return [];
  if (!reader.hasCapability(resource.capabilityWrite ?? null)) return [];
  return resource.fields.filter((field) => field.edit && reader.hasCapability(field.edit.capability ?? null));
}

export const hasEditableFields = (resource: RecordResource) => resource.fields.some((field) => field.edit);

/** What a list shows before anyone picks columns: at most eight that a person can read. */
export function defaultHidden(resource: RecordResource): string[] {
  const shown = resource.fields
    .filter(
      (field) =>
        field.type !== 'json' &&
        field.key !== resource.tenantField &&
        (field.type !== 'id' || nameSource(field.key)),
    )
    .slice(0, 8);
  return resource.fields.filter((field) => !shown.includes(field)).map((field) => field.key);
}

export const isStatusField = (field: RecordField) => field.type === 'choice' || isStatusKey(field.key);
export const nameField = (resource: RecordResource) =>
  resource.fields.find((field) => NAME_KEYS.includes(field.key) && field.type !== 'json');
