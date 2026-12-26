// manifest.ts: reads and writes the parts of a listing's contract that a person fills in.
// The accepted shapes follow automation_marketplace_manifest_keys_v1 in
// supabase/migrations/20261019022000_automation_marketplace_rpcs_v1.sql.
import type { AuthType, ScopeType } from '@/lib/data-source/automation-marketplace';

type Row = Record<string, unknown>;

export const AUTH_TYPES: AuthType[] = [
  'api_key',
  'bearer_token',
  'basic_auth',
  'hmac_shared_secret',
  'oauth2_authorization_code_pkce',
];
export const SCOPE_TYPES: ScopeType[] = ['tenant', 'client', 'sender'];
// The installer's own identifiers, which the server fills in at install time.
const SCOPE_PLACEHOLDERS = [
  'scope_type',
  'scope_id',
  'organization_id',
  'tenant_id',
  'client_id',
  'sender_id',
];
const VALUE_WORDS = ['keys', 'properties', 'required', 'type', 'title', 'description'];

export interface ListingValue {
  key: string;
  type: 'text' | 'number' | 'yes_no';
}

export interface ListingConnection {
  key: string;
  /** Empty when any kind of connection is accepted. */
  authTypes: AuthType[];
}

export interface Requirements {
  values: ListingValue[];
  connections: ListingConnection[];
  scopeTypes: ScopeType[];
}

const record = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const known = <T extends string>(options: T[], value: unknown): T[] =>
  options.filter((option) => list(value).includes(option));

export function readRequirements(manifest: unknown): Requirements {
  const root = record(manifest);
  const schema = record(root.variable_schema);
  const definitions = record(schema.properties ?? schema);
  const keys = Array.isArray(schema.keys)
    ? schema.keys.map(String)
    : Object.keys(definitions).filter((key) => schema.properties !== undefined || !VALUE_WORDS.includes(key));
  const needs = record(root.connection_requirements);
  const connections = Array.isArray(needs.bindings)
    ? needs.bindings.map((entry) => ({
        key: String(record(entry).key ?? entry),
        authTypes: known(AUTH_TYPES, record(entry).auth_types),
      }))
    : Object.keys(needs)
        .filter((key) => key !== 'bindings')
        .map((key) => ({ key, authTypes: known(AUTH_TYPES, record(needs[key]).auth_types) }));
  const scopes = record(root.install_constraints).allowed_target_scope_types;
  return {
    values: keys.map((key) => {
      const type = record(definitions[key]).type;
      return {
        key,
        type: type === 'number' || type === 'integer' ? 'number' : type === 'boolean' ? 'yes_no' : 'text',
      };
    }),
    connections,
    scopeTypes: Array.isArray(scopes) ? known(SCOPE_TYPES, scopes) : SCOPE_TYPES,
  };
}

export interface ManifestInput extends Omit<Requirements, 'values'> {
  title: string;
  summary: string;
  values: string[];
}

/** Keeps every part of `base` that the form does not show, so a new version does not drop earlier rules. */
export function writeManifest(base: unknown, input: ManifestInput): Row {
  const root = record(base);
  const schema = record(root.variable_schema);
  const definitions = record(schema.properties ?? schema);
  const constraints = record(root.install_constraints);
  return {
    docs: {},
    dependency_requirements: { required_assets: [] },
    capability_requirements: [],
    egress_profile: {},
    compatibility: {},
    ...root,
    // The server replaces this with the hash of what it stores.
    artifact_hash: '',
    display: { ...record(root.display), title: input.title, summary: input.summary },
    variable_schema: {
      keys: input.values,
      properties: Object.fromEntries(
        input.values.map((key) => [key, { type: 'string', ...record(definitions[key]) }]),
      ),
    },
    connection_requirements: {
      bindings: input.connections.map(({ key, authTypes }) =>
        authTypes.length ? { key, auth_types: authTypes } : { key },
      ),
    },
    install_constraints: {
      ...constraints,
      allowed_target_scope_types: input.scopeTypes,
      allowed_scope_placeholders: [
        ...new Set([...list(constraints.allowed_scope_placeholders), ...SCOPE_PLACEHOLDERS]),
      ],
    },
  };
}

/** Values keep the type the listing asks for. */
export function typedValues(values: ListingValue[], entered: Record<string, string>): Row {
  return Object.fromEntries(
    values.map(({ key, type }) => {
      const raw = (entered[key] ?? '').trim();
      return [key, type === 'number' ? Number(raw) : type === 'yes_no' ? raw === 'yes' : raw];
    }),
  );
}

export const PLACEHOLDER_NAME = /^[A-Za-z0-9_-]+$/;

export function splitNames(value: string): string[] {
  return [...new Set(value.split(/[\s,،]+/).filter(Boolean))];
}
