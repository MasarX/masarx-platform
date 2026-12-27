// shared.tsx: rows, words and small form parts used by every automation marketplace view.
import { useId, type ReactNode } from 'react';
import { Chip, type ChipKind } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useMarketplaceWrite } from '@/lib/automation-marketplace-queries';
import { CAP } from '@/lib/capabilities';
import {
  marketplaceError,
  type AssetKind,
  type AuthType,
  type ScopeType,
  type Visibility,
} from '@/lib/data-source/automation-marketplace';
import { useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useCompleteResourceList } from '@/lib/queries';

export type View = 'browse' | 'installed' | 'connections' | 'reviews';

export interface ListingRow extends Record<string, unknown> {
  id: string;
  asset_kind: AssetKind;
  title: string;
  summary?: string | null;
  visibility: Visibility;
  publication_status: string;
  latest_listing_version_id?: string | null;
  updated_at?: string | null;
}

export interface VersionRow extends Record<string, unknown> {
  id: string;
  listing_id: string;
  listing_version_no: number;
  asset_kind: AssetKind;
  visibility: Visibility;
  publication_status: string;
  source_snapshot_id?: string | null;
  manifest?: unknown;
  docs?: Record<string, unknown> | null;
  created_at?: string | null;
}

export interface InstallRow extends Record<string, unknown> {
  id: string;
  listing_id: string;
  installed_from_listing_version_id: string;
  current_listing_version_id: string;
  asset_kind: AssetKind;
  target_scope_type: ScopeType;
  target_scope_id: string;
  install_status: string;
  installed_resource_id?: string | null;
  upgrade_available?: boolean | null;
  forked_at?: string | null;
  installed_at?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ConnectionRow extends Record<string, unknown> {
  id: string;
  owner_scope_type: ScopeType;
  owner_scope_id: string;
  provider_key: string;
  name: string;
  auth_type: AuthType;
  status: string;
  credential_generation?: number | null;
  last_tested_credential_generation?: number | null;
  last_tested_at?: string | null;
  last_rotated_at?: string | null;
  expires_at?: string | null;
}

export interface ReviewRow extends Record<string, unknown> {
  id: string;
  listing_version_id: string;
  review_status: string;
  submission_notes?: string | null;
  decision_notes?: string | null;
  created_at?: string | null;
  reviewed_at?: string | null;
}

const TONES: Record<string, ChipKind> = {
  approved: 'good',
  installed: 'good',
  ready: 'good',
  submitted: 'info',
  pending: 'info',
  forked: 'info',
  rejected: 'danger',
  revoked: 'danger',
  test_failed: 'danger',
  reauth_required: 'warn',
  rotate_required: 'warn',
};

/** One word from the catalog group, or "Unknown" when the server sends a value this screen does not know. */
export function useWord() {
  const { t } = useI18n();
  return (group: 'kind' | 'visibility' | 'status' | 'auth' | 'scope', value: unknown): string =>
    t(`automationMarketplace.${group}.${String(value ?? '')}`, t('automationMarketplace.unknown'));
}

export function StatusChip({ value }: { value: string }) {
  const word = useWord();
  return <Chip label={word('status', value)} kind={TONES[value] ?? 'neutral'} size="xs" />;
}

/** The refusal in plain words, with the names the author still has to add. */
export function WriteError({ error }: { error: unknown }) {
  const { t, fmtList } = useI18n();
  if (!error) return null;
  const { reason, names } = marketplaceError(error);
  return (
    <StateView
      kind="error"
      title={t(
        reason === 'unconfirmed'
          ? 'automationMarketplace.errors.unconfirmedTitle'
          : 'automationMarketplace.errors.title',
      )}
      hint={
        <>
          {t(`automationMarketplace.errors.${reason}`)}
          {names.length ? (
            <>
              {' '}
              <bdi dir="ltr">{fmtList(names)}</bdi>
            </>
          ) : null}
        </>
      }
    />
  );
}

/** A write that shows its success as a message and keeps a refusal beside the form. */
export function useWrite<Input, Result>(write: (input: Input) => Promise<Result>, success?: string) {
  const mutation = useMarketplaceWrite(write);
  return {
    pending: mutation.isPending,
    error: mutation.error,
    run: (input: Input, done?: (result: Result) => void) =>
      mutation.mutate(input, {
        onSuccess: (result) => {
          if (success) pushToast(success, 'good');
          done?.(result);
        },
      }),
  };
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: (id: string, hintId: string | undefined) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {children(id, hint ? `${id}-hint` : undefined)}
      {hint ? (
        <span className="field__hint" id={`${id}-hint`}>
          {hint}
        </span>
      ) : null}
    </div>
  );
}

export function TextField({
  label,
  hint,
  value,
  onChange,
  type = 'text',
  rows,
  required,
  technical,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  type?: 'text' | 'password' | 'number' | 'date';
  rows?: number;
  required?: boolean;
  /** Codes and secrets read left to right in both languages. */
  technical?: boolean;
}) {
  return (
    <Field label={label} hint={hint}>
      {(id, hintId) => {
        const shared = {
          id,
          value,
          required,
          'aria-describedby': hintId,
          dir: technical ? ('ltr' as const) : undefined,
          onChange: (event: { target: { value: string } }) => onChange(event.target.value),
        };
        return rows ? (
          <textarea {...shared} rows={rows} />
        ) : (
          <input
            {...shared}
            type={type}
            autoComplete={type === 'password' ? 'new-password' : 'off'}
            spellCheck={!technical}
          />
        );
      }}
    </Field>
  );
}

export function SelectField({
  label,
  hint,
  value,
  onChange,
  options,
  placeholder,
}: {
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  placeholder?: string;
}) {
  return (
    <Field label={label} hint={hint}>
      {(id, hintId) => (
        <select
          id={id}
          value={value}
          aria-describedby={hintId}
          onChange={(event) => onChange(event.target.value)}
        >
          {placeholder === undefined ? null : <option value="">{placeholder}</option>}
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

export function Actions({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBlock: 14 }}>{children}</div>;
}

interface NamedRow extends Record<string, unknown> {
  id: string;
  name?: string | null;
}

export type Scope = { type: ScopeType; id: string };

/** The places a copy or connection can live, with their names. Client and sender lists load only when `types` asks for them. */
export function useScopes(types: ScopeType[]) {
  const word = useWord();
  const { scope } = useIdentity();
  const tenant = scope.tenant
    ? { id: scope.tenant.id, label: scope.tenant.label || word('scope', 'tenant') }
    : null;
  const canReadClients = useCapability(CAP.CLIENTS_READ);
  const canReadSenders = useCapability(CAP.SENDERS_READ);
  const clients = useCompleteResourceList<NamedRow>('clients', undefined, {
    enabled: canReadClients && types.includes('client'),
  });
  const senders = useCompleteResourceList<NamedRow>('senders', undefined, {
    enabled: canReadSenders && types.includes('sender'),
  });
  const rows = { client: clients.data?.rows ?? [], sender: senders.data?.rows ?? [] };
  return {
    tenantId: tenant?.id ?? null,
    options: (type: ScopeType) =>
      type === 'tenant'
        ? tenant
          ? [{ value: tenant.id, label: tenant.label }]
          : []
        : rows[type].map((row) => ({ value: row.id, label: row.name || word('scope', type) })),
    name: ({ type, id }: Scope): string => {
      if (type === 'tenant') return tenant?.id === id ? tenant.label : word('scope', type);
      const name = rows[type]?.find((row) => row.id === id)?.name;
      return name ? `${word('scope', type)}: ${name}` : word('scope', type);
    },
  };
}

/** Pick where something is created. */
export function ScopeFields({
  types,
  value,
  onChange,
}: {
  types: ScopeType[];
  value: Scope;
  onChange: (scope: Scope) => void;
}) {
  const { t } = useI18n();
  const word = useWord();
  const scopes = useScopes([value.type]);
  const pick = (type: ScopeType) => onChange({ type, id: type === 'tenant' ? (scopes.tenantId ?? '') : '' });
  return (
    <>
      <SelectField
        label={t('automationMarketplace.form.where')}
        value={value.type}
        onChange={(type) => pick(type as ScopeType)}
        options={types.map((type) => ({ value: type, label: word('scope', type) }))}
      />
      {value.type === 'tenant' ? null : (
        <SelectField
          label={word('scope', value.type)}
          value={value.id}
          onChange={(id) => onChange({ type: value.type, id })}
          options={scopes.options(value.type)}
          placeholder={t('automationMarketplace.form.choose')}
        />
      )}
      {value.type === 'tenant' && !scopes.tenantId ? (
        <p className="field__hint" role="status">
          {t('automationMarketplace.form.chooseTenant')}
        </p>
      ) : null}
    </>
  );
}
