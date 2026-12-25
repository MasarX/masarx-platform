// _customer-migration.ts: types, starting rules and pure readers for the customer migration steps.
import type { ChipKind } from '@/components/Chip';
import type { LogisticsCustomerMigrationResult } from '@/lib/api';

type Json = Record<string, unknown>;

export interface MigrationSource extends Json {
  id: string;
  source_key?: string | null;
  display_name: string;
  provider_name?: string | null;
  plugin_key?: string | null;
  plugin_version_id?: string | null;
  plugin_binding_id?: string | null;
  plugin_version_status?: string | null;
  status: string;
}

export interface MigrationProfile extends Json {
  id: string;
  source_id: string;
  profile_key?: string | null;
  display_name: string;
  status: string;
  mapping_rules?: Json | null;
  validation_rules?: Json | null;
}

export interface MigrationRequest extends Json {
  id: string;
  request_key: string;
  mode: string;
  status: string;
  external_batch_id: string;
  imported_client_id?: string | null;
  imported_client_name?: string | null;
  validation_summary?: Json | null;
  result_summary?: Json | null;
  redaction_summary?: Json | null;
  workflow_run_id?: string | null;
  decision_log_id?: string | null;
  updated_at?: string | null;
}

export type MigrationResult = LogisticsCustomerMigrationResult;

export interface MigrationSetup {
  displayName: string;
  sourceKey: string;
  providerName: string;
  profileName: string;
  profileKey: string;
  mappingRules: string;
  validationRules: string;
}

const DEFAULT_MAPPING_RULES = {
  version: 1,
  objects: {
    client: {
      source_path: '$.client',
      field_mappings: { name: '$.name', slug: '$.slug', sla_tier: '$.sla' },
    },
  },
  collections: {
    recipients: {
      source_path: '$.customers[*]',
      field_mappings: {
        external_id: '$.external_id',
        name: '$.name',
        phone_number: '$.phone',
        email: '$.email',
      },
    },
  },
};

const DEFAULT_VALIDATION_RULES = {
  version: 1,
  required_paths: ['$.client.name', '$.client.slug'],
  required_collections: [{ path: '$.recipients', min_items: 1, required_fields: ['name', 'phone_number'] }],
  limits: { max_recipients: 100, max_payload_bytes: 262144 },
  conflict_policy: {
    client_slug: 'fail',
    recipient_external_id: 'fail',
    recipient_phone_number: 'fail',
  },
};

export const SAMPLE_PAYLOAD = JSON.stringify(
  {
    client: { name: 'Example Migration Client', slug: 'example-migration-client', sla: 'standard' },
    customers: [
      {
        external_id: 'FIXTURE-001',
        name: 'Example Recipient One',
        phone: '+12025550101',
        email: 'recipient-one@example.invalid',
      },
      {
        external_id: 'FIXTURE-002',
        name: 'Example Recipient Two',
        phone: '+12025550102',
        email: 'recipient-two@example.invalid',
      },
    ],
  },
  null,
  2,
);

export const DEFAULT_SETUP: MigrationSetup = {
  displayName: 'Example Legacy CRM',
  sourceKey: 'example-legacy-crm',
  providerName: 'Example Source Provider',
  profileName: 'Clients and customers',
  profileKey: 'clients-and-customers',
  mappingRules: JSON.stringify(DEFAULT_MAPPING_RULES, null, 2),
  validationRules: JSON.stringify(DEFAULT_VALIDATION_RULES, null, 2),
};

/** Fills the setup form from a saved source, so a save updates that source. */
export function setupFromSaved(
  source: MigrationSource,
  profile: MigrationProfile | undefined,
): MigrationSetup {
  return {
    displayName: source.display_name,
    sourceKey: source.source_key ?? '',
    providerName: source.provider_name ?? '',
    profileName: profile?.display_name ?? DEFAULT_SETUP.profileName,
    profileKey: profile?.profile_key ?? DEFAULT_SETUP.profileKey,
    mappingRules: profile?.mapping_rules
      ? JSON.stringify(profile.mapping_rules, null, 2)
      : DEFAULT_SETUP.mappingRules,
    validationRules: profile?.validation_rules
      ? JSON.stringify(profile.validation_rules, null, 2)
      : DEFAULT_SETUP.validationRules,
  };
}

/** Parses a JSON object. Null for anything else: the parser's own message can quote personal data. */
export function parseObject(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

/** Reads a count that the server sends as a number, a numeric string or a list. */
export function countOf(summary: Json | null | undefined, ...keys: string[]): number {
  for (const key of keys) {
    const value = summary?.[key];
    if (value == null || value === '') continue;
    if (Array.isArray(value)) return value.length;
    const count = Number(value);
    if (Number.isFinite(count)) return count;
  }
  return 0;
}

export function checkPassed(result: MigrationResult | null): boolean {
  return Boolean(
    result &&
    result.ok !== false &&
    result.status !== 'failed' &&
    countOf(result.validation_summary, 'errors') === 0,
  );
}

export interface MigrationProblem {
  /** Row in the recipients list, counted from 1. Null when the problem is not about one row. */
  row: number | null;
  field: string | null;
  code: string;
}

/** Takes only the place and the reason of each problem, never a submitted value. */
export function readProblems(result: MigrationResult | null): MigrationProblem[] {
  const summary = result?.validation_summary?.errors;
  const list = Array.isArray(summary) ? summary : result?.error?.details;
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is Json => Boolean(item) && typeof item === 'object')
    .map((item) => {
      const path = typeof item.path === 'string' ? item.path : '';
      const row = /\[(\d+)\]/.exec(path);
      const field = path
        .split('.')
        .pop()
        ?.replace(/\[.*?\]/g, '');
      return {
        row: row ? Number(row[1]) + 1 : null,
        field: field && field !== '$' ? field : null,
        code: typeof item.code === 'string' ? item.code : '',
      };
    });
}

export interface RuleRow {
  id: string;
  group: string;
  field: string;
  path: string;
  required: boolean;
}

function asObject(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

/** One row per matched field, from stored mapping and validation rules. */
export function readRules(mapping: Json | null | undefined, validation: Json | null | undefined): RuleRow[] {
  const required = new Set<string>();
  for (const path of Array.isArray(validation?.required_paths) ? validation.required_paths : []) {
    required.add(String(path).replace(/^\$\./, ''));
  }
  const lists = Array.isArray(validation?.required_collections) ? validation.required_collections : [];
  for (const item of lists.map(asObject)) {
    const group = String(item.path ?? '').replace(/^\$\./, '');
    const fields = Array.isArray(item.required_fields) ? item.required_fields : [];
    fields.forEach((field) => required.add(`${group}.${String(field)}`));
  }
  // Older profiles keep the fields directly under the group, without a shared source path.
  const flat = mapping && !mapping.objects && !mapping.collections ? mapping : {};
  return [asObject(mapping?.objects), asObject(mapping?.collections), flat].flatMap((section) =>
    Object.entries(section).flatMap(([group, raw]) => {
      const entry = section === flat ? { field_mappings: raw } : asObject(raw);
      const base = String(('source_path' in entry && entry.source_path) || '$').replace(/^\$\.?/, '');
      return Object.entries(asObject(entry.field_mappings))
        .filter(([, path]) => typeof path === 'string')
        .map(([field, path]) => ({
          id: `${group}.${field}`,
          group,
          field,
          path: [base, String(path).replace(/^\$\.?/, '')].filter(Boolean).join('.'),
          required: required.has(`${group}.${field}`),
        }));
    }),
  );
}

export function migrationTone(status: string): ChipKind {
  if (['completed', 'validated', 'active', 'configured'].includes(status)) return 'good';
  return status === 'failed' ? 'danger' : 'neutral';
}
