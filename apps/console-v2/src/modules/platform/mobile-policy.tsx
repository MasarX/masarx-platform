// mobile-policy.tsx — the ten driver-app policies, one at a time as plain values, beside a
// phone that shows the result; and the registered devices with their check status. A change
// goes through the same `request_settings_change_v1` flow as platform/config.

import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { PageHeader } from '@/components/PageHeader';
import { ScopePill } from '@/components/ScopePill';
import { LadderViz } from '@/components/LadderViz';
import { StateView } from '@/components/StateView';
import type { SettingsChangePreviewResult } from '@/components/SettingsChangeForm';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import {
  useResourceList,
  useResolveMobilePolicy,
  useRevokeDevice,
  useProposeSettingsChange,
} from '@/lib/queries';
import { useCapability, useIdentity } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { useModal } from '@/hooks/useOverlay';
import { pushToast } from '@/components/toastStore';
import { getLookups } from '@/lib/api';
import type { Scope, SettingsResolution, ScopeType } from '@/types/domain';
import { catalogLabel } from '@/lib/decision-labels';
import { fill, fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { ModuleTabPanel, ModuleTabs } from './module-tabs';
import { SettingChangeForm, requestableLevels } from './setting-change-form';
import { settingLevel, settingName, settingValueText } from './setting-labels';
import { SettingValue } from './setting-value';

// W-Cycle-E2 (P2 #11) — resolves the canonical scope identifier for a given
// ladder tier from the active identity scope chain. Mirrors the helper at
// `feature-flags.tsx#resolveScopeId`. Replaces the prior hardcoded
// `tenant ? tenantId : (global ? 'global' : tenantId)` ternary cascade in
// PolicyEditorCard. Returns an empty string when the scope chain has no entry
// for the resolved tier — callers render an empty ScopePill ID rather than
// silently falling through to tenantId for unknown tiers.
function resolveScopeId(scopeType: string, scope: Scope): string {
  if (scopeType === 'global') return 'global';
  const target = (scope as Record<string, { id?: string } | undefined>)[scopeType];
  return target?.id ?? '';
}

function formatResolutionReference(value: string | null | undefined, t: Translate): ReactNode {
  const id = value?.trim();
  if (!id) return t('platformMobilePolicy.helpers.resolutionPending');
  if (id.length <= 12) return <bdi>{id}</bdi>;
  return fillNodes(t('platformMobilePolicy.helpers.resolutionShort'), {
    head: <bdi>{id.slice(0, 4)}</bdi>,
    tail: <bdi>{id.slice(-4)}</bdi>,
  });
}

// The ten driver-app policies, grouped by what they are for.
const POLICY_GROUPS = [
  { key: 'screens', policies: ['mobile_visibility_policy', 'navigation_policy', 'map_policy', 'ux_safety_policy'] },
  { key: 'work', policies: ['communication_policy', 'address_policy'] },
  {
    key: 'safety',
    policies: ['driver_safety_policy', 'device_policy', 'mobile_attestation_policy', 'mobile_diagnostics_policy'],
  },
] as const;
const POLICY_COUNT = POLICY_GROUPS.reduce((total, group) => total + group.policies.length, 0);

// SCHEMA-DRIFT NOTE (Wave 6 / W6-6, updated W13-3 + W14-7 — see
// __audit__/SCHEMA-DRIFT/PLATFORM.md §5):
// FE shape on canonical `user_devices`. W13-3 surfaces canonical column
// names (`device_identifier_sha256`, `device_platform`) as additive optional
// fields alongside the legacy FE aliases.
//
// W14-7 close-out — dropped FE-fictional `model` / `attestation_status` /
// `trusted_at` from the row interface:
//   • `model` → resolves through canonical `metadata` jsonb projection
//     (`metadata->>'model'`) via `modelOf(d)`; the seed has been migrated to
//     nest the device model under canonical `metadata.model`.
//   • `attestation_status` + `trusted_at` → resolve through the canonical
//     `v_user_device_summary` paired projection view (W39 closure;
//     supabase/migrations/202604303100_v_user_device_summary.sql). The view
//     projects `metadata.model` → top-level `model`,
//     `metadata.attestation.status` → top-level `attestation_status`, and
//     `metadata.attestation.trusted_at` → top-level `attestation_trusted_at`
//     so the FE row consumer no longer needs metadata-helper bridges in
//     production. The `modelOf` / `attestationStatusOf` helpers below
//     remain as fallback for legacy seed-mode rows that still nest the
//     fields under `metadata.*`.
interface DeviceRow extends Record<string, unknown> {
  id: string;                     // SSOT: user_devices.id
  user_id: string;                // SSOT: user_devices.user_id
  device_id: string;              // Legacy alias for user_devices.device_identifier_sha256
  device_identifier_sha256?: string;  // SSOT: user_devices.device_identifier_sha256 (canonical)
  platform: string;               // Legacy alias for user_devices.device_platform
  device_platform?: string;       // SSOT: user_devices.device_platform (canonical)
  os_version?: string;            // SSOT: user_devices.os_version
  last_seen_at?: string;          // SSOT: user_devices.last_seen_at
  revoked_at?: string | null;
  revoked_reason?: string | null;
  is_revoked?: boolean | null;
  /** W39 — projected from `v_user_device_summary.model`
   *  (`user_devices.metadata->>'model'`). Fallback resolver `modelOf(row)`
   *  reads the metadata jsonb when this top-level field is absent. */
  model?: string | null;
  /** W39 — projected from `v_user_device_summary.attestation_status`
   *  (`user_devices.metadata->'attestation'->>'status'`). Fallback resolver
   *  `attestationStatusOf(row)` reads the metadata jsonb when this
   *  top-level field is absent. */
  attestation_status?: string | null;
  /** W39 — projected from `v_user_device_summary.attestation_trusted_at`
   *  (`user_devices.metadata->'attestation'->>'trusted_at'`). */
  attestation_trusted_at?: string | null;
  /** Canonical jsonb column from `public.user_devices.metadata` — retained
   *  on the projection view as `metadata` for surfaces that need to
   *  inspect the full jsonb (capability chips, additional drawer
   *  projections). */
  metadata?: Record<string, unknown> | null;
}

/** W14-7 / W39 — Resolve device `model`, preferring the canonical
 *  `v_user_device_summary.model` projection (W39 paired view) and falling
 *  back to `user_devices.metadata->>'model'` for legacy seed rows. */
function modelOf(row: DeviceRow): string | undefined {
  if (typeof row.model === 'string' && row.model.length > 0) return row.model;
  const v = row.metadata?.['model'];
  return typeof v === 'string' ? v : undefined;
}

/** W14-7 / W39 — Resolve attestation status, preferring the canonical
 *  `v_user_device_summary.attestation_status` projection (W39 paired
 *  view) and falling back to `metadata.attestation.status` for legacy
 *  seed rows. */
function attestationStatusOf(row: DeviceRow): string | undefined {
  if (typeof row.attestation_status === 'string' && row.attestation_status.length > 0) {
    return row.attestation_status;
  }
  const att = row.metadata?.['attestation'];
  if (att && typeof att === 'object' && !Array.isArray(att)) {
    const v = (att as Record<string, unknown>)['status'];
    if (typeof v === 'string') return v;
  }
  return undefined;
}

function isDeviceRevoked(row: DeviceRow): boolean {
  return row.is_revoked === true || Boolean(row.revoked_at);
}

function deviceAccessStateOf(row: DeviceRow): 'revoked' | 'active' {
  return isDeviceRevoked(row) ? 'revoked' : 'active';
}

// W38-PLATFORM closure: removed `trustedAtOf` helper which was defined
// but had ZERO consumers in this module (verified via grep). Per
// AGENTS.md "no defensive backwards-compat shims for hypothetical
// future requirements", the helper is removed. If a future revision
// surfaces `trusted_at` from `mobile_attestation_records`, a paired
// projection view consumed via `useResourceList` is the canonical path
// rather than a metadata-projection helper.

function attestationLabel(status: string, t: Translate): string {
  return catalogLabel(t, 'platformMobilePolicy.deviceCheck', status.toLowerCase()) ?? settingValueText(status, t);
}

function attestationTone(status: string): ChipKind {
  const row = ((getLookups('mobile_attestation_status') ?? []) as Array<{ value: string; tone?: ChipKind }>).find(
    (option) => option.value === status.toLowerCase(),
  );
  return row?.tone ?? 'neutral';
}

// W50 — Attestation filter chips derive from canonical
// `mobile_attestation_status` lookup (`getLookups('mobile_attestation_status')`)
// with an `'all'` sentinel prepended for the "show all" chip. No hardcoded
// status array; if the lookup is empty (canonical seed gap), the device tab
// renders a `<StateView kind="error" />` instead of a degraded chip set.
type AttestationFilter = string;

// W14-7 / W39 — `model` + `attestation_status` are projected as top-level
// columns by the canonical paired view `v_user_device_summary` (W39
// closure). DataTable column keys now point to the canonical projection
// columns; the `render` callbacks fall through `modelOf` /
// `attestationStatusOf` so legacy seed rows that still nest the values
// under `metadata.*` continue to render identically.
function deviceColumns(t: Translate): DataTableColumn<DeviceRow>[] {
  return [
    { key: 'device_id', label: t('platformMobilePolicy.mobilePolicyModule.colDevice'), mono: true, sortable: true, filterable: true },
    { key: 'user_id', label: t('platformMobilePolicy.mobilePolicyModule.colUser'), mono: true, sortable: true, filterable: true },
    { key: 'platform', label: t('platformMobilePolicy.mobilePolicyModule.colPlatform'), sortable: true, filterable: true, render: (raw) => <bdi>{settingValueText(String(raw ?? ''), t) || '—'}</bdi> },
    {
      key: 'model',
      label: t('platformMobilePolicy.mobilePolicyModule.colModel'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => <bdi>{modelOf(row) ?? '—'}</bdi>,
    },
    { key: 'os_version', label: t('platformMobilePolicy.mobilePolicyModule.colOs'), sortable: true },
    {
      key: 'attestation_status',
      label: t('platformMobilePolicy.mobilePolicyModule.colAttestation'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => {
        const status = attestationStatusOf(row);
        return status ? <Chip label={attestationLabel(status, t)} kind={attestationTone(status)} size="xs" /> : '—';
      },
      searchText: (row) => attestationLabel(attestationStatusOf(row) ?? '', t),
    },
    {
      key: 'access_state',
      label: t('platformMobilePolicy.mobilePolicyModule.colAccess'),
      sortable: true,
      filterable: true,
      render: (_raw, row) => t(`platformMobilePolicy.helpers.accessState.${deviceAccessStateOf(row)}`),
    },
    {
      key: 'revoked_reason',
      label: t('platformMobilePolicy.mobilePolicyModule.colRevocation'),
      filterable: true,
      render: (_raw, row) => {
        if (!isDeviceRevoked(row)) return t('platformMobilePolicy.mobilePolicyModule.notRevoked');
        return row.revoked_reason ?? t('platformMobilePolicy.mobilePolicyModule.revokedByBackend');
      },
    },
    { key: 'last_seen_at', label: t('platformMobilePolicy.mobilePolicyModule.colLastSeen'), format: 'datetime', sortable: true },
  ];
}

interface PolicyResolutionShape {
  category: string;
  value: Record<string, unknown> | unknown[] | string | number | boolean | null;
  resolved_from: string;
  ladder_path?: SettingsResolution['ladder_path'];
  settings_resolution_id?: string;
  override_of?: string | null;
  resolver?: string;
  // legacy backward-compat field names
  srlv?: string;
  overrides?: string;
}

// W54-D — `scope_type_registry` row shape mirrors the canonical SSOT seed
// (`scope_type_registry` in policies.js + the paired backend migration
// 202601301100_scope_registry_ssot.sql). Drives the Scope <select> options
// for the Change-request form so the option list stays row-driven instead
// of an inline `<option>` literal cluster.
interface ScopeTypeRegistryRow {
  id: string;
  scope_type: string;
  description?: string;
  ladder_rank: number;
  is_enabled?: boolean;
}

function PolicyChangeForm({ category, onClose }: { category: string; onClose: () => void }) {
  const { t } = useI18n();
  const propose = useProposeSettingsChange();
  const { scope, user } = useIdentity();
  const { data, isLoading } = useResolveMobilePolicy(category);
  const levelsQuery = useResourceList<ScopeTypeRegistryRow>('scope_type_registry');
  const levels = (levelsQuery.data?.rows ?? [])
    .filter((row) => row.is_enabled !== false)
    .slice()
    .sort((a, b) => a.ladder_rank - b.ladder_rank)
    .map((row) => row.scope_type as ScopeType);

  if (isLoading || levelsQuery.isLoading) return <StateView kind="loading" />;
  return (
    <SettingChangeForm
      category={category}
      levels={requestableLevels(
        levels,
        (level) => resolveScopeId(level, scope),
        user.access_scope_type === 'platform',
      )}
      defaultLevel="tenant"
      initialValue={(data as PolicyResolutionShape | null | undefined)?.value ?? undefined}
      writeCapabilities={[CAP.SETTINGS_WRITE]}
      onClose={onClose}
      onSubmit={async ({ scopeType, value, justification, dryRun }) => {
        try {
          const result = (await propose.mutateAsync({
            category,
            scope: { [scopeType]: { id: resolveScopeId(scopeType, scope) } },
            value: JSON.parse(value) as unknown,
            dryRun,
            justification,
          })) as SettingsChangePreviewResult;
          pushToast(
            t(dryRun ? 'platformMobilePolicy.changeRequestForm.previewReady' : 'platformMobilePolicy.changeRequestForm.submitted'),
            'good',
          );
          if (!dryRun) onClose();
          return result;
        } catch {
          // The form says that nothing was sent.
          return undefined;
        }
      }}
    />
  );
}

function DeviceRevokeForm({
  row,
  onClose,
}: {
  row: DeviceRow;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const revokeDevice = useRevokeDevice();
  const [reason, setReason] = useState('');
  const deviceId = String(row.device_id ?? row.device_identifier_sha256 ?? row.id);
  const trimmedReason = reason.trim();

  const submit = async () => {
    if (!trimmedReason) {
      pushToast(t('platformMobilePolicy.deviceRevokeForm.revocationReasonRequired'), 'warn');
      return;
    }
    try {
      await revokeDevice.mutateAsync({ deviceId: row.id, revokedReason: trimmedReason });
      pushToast(fill(t('platformMobilePolicy.deviceRevokeForm.revoked'), { deviceId }), 'good');
      onClose();
    } catch (err) {
      pushToast(fill(t('platformMobilePolicy.deviceRevokeForm.revokeFailed'), { value: String((err as Error)?.message || t('platformMobilePolicy.deviceRevokeForm.unknownError')) }), 'danger');
    }
  };

  return (
    <div className="form-grid" data-testid="mobile-device-revoke-form">
      <p className="state__hint">
        {t('platformMobilePolicy.deviceRevokeForm.revokeBackendAccessFor')} <bdi className="mono">{deviceId}</bdi>
        {t('platformMobilePolicy.deviceRevokeForm.theDevicesTableRefreshes')}
      </p>
      <label className="field__label" htmlFor={`mobile-device-revoke-reason-${row.id}`}>
        {t('platformMobilePolicy.deviceRevokeForm.revocationReason')}
      </label>
      <input
        id={`mobile-device-revoke-reason-${row.id}`}
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        placeholder={t('platformMobilePolicy.deviceRevokeForm.lostDeviceReplacedScanner')}
      />
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        <Button label={t('platformMobilePolicy.deviceRevokeForm.cancel')} kind="ghost" onClick={onClose} />
        <Button
          label={revokeDevice.isPending ? t('platformMobilePolicy.deviceRevokeForm.revoking') : t('platformMobilePolicy.deviceRevokeForm.confirmRevoke')}
          kind="danger"
          capability={CAP.USER_DEVICES_WRITE}
          disabled={!trimmedReason || revokeDevice.isPending}
          onClick={() => void submit()}
        />
      </div>
    </div>
  );
}

function PolicyCard({
  category,
  scope,
  onRequestChange,
}: {
  category: string;
  scope: Scope;
  onRequestChange: () => void;
}) {
  const { t } = useI18n();
  const { data, isLoading, isError, refetch } = useResolveMobilePolicy(category);
  const resolved = data as PolicyResolutionShape | undefined;
  const resolvedFrom = resolved?.resolved_from || 'global';
  const overrides = resolved?.overrides ?? resolved?.override_of ?? null;

  const resolverName = `resolve_${category}()`;
  return (
    <section data-testid={`policy-card-${category}`} style={{ display: 'grid', gap: '14px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <h2 style={{ fontFamily: 'var(--font-display)', fontWeight: 600, fontSize: '18px', margin: 0 }}>
          {settingName(category, t)}
        </h2>
        <ScopePill scopeType={resolvedFrom} scopeId={resolveScopeId(resolvedFrom, scope)} />
        {overrides ? (
          <Chip
            label={fill(t('platformMobilePolicy.policyEditorCard.overrides'), {
              resolvedFrom: settingLevel(String(resolvedFrom), t),
              overrides: settingLevel(String(overrides), t),
            })}
            kind="warn"
            size="xs"
          />
        ) : null}
        <span style={{ flex: 1 }} />
        <Button
          label={t('platformMobilePolicy.policyEditorCard.requestChange')}
          iconName="edit"
          kind="primary"
          capability={CAP.SETTINGS_WRITE}
          onClick={onRequestChange}
        />
      </div>

      {isLoading ? (
        <StateView kind="loading" />
      ) : isError ? (
        <StateView kind="error" onRetry={() => void refetch()} />
      ) : !resolved ? (
        <StateView kind="empty" hint={t('platformMobilePolicy.policyEditorCard.noPolicyResolved')} />
      ) : (
        <SettingValue value={resolved.value} />
      )}

      {resolved?.ladder_path?.length ? (
        <div>
          <h3 className="eyebrow">{t('platformMobilePolicy.policyEditorCard.scopeLadder')}</h3>
          <LadderViz resolution={resolved as unknown as SettingsResolution} />
        </div>
      ) : null}

      <details style={{ fontSize: '11px', color: 'var(--ink-3)' }}>
        <summary style={{ cursor: 'pointer', padding: '4px 0' }}>
          {t('platformMobilePolicy.policyEditorCard.technicalDetails')}
        </summary>
        <div className="mono" style={{ overflowWrap: 'anywhere' }}>
          <bdi>{resolverName}</bdi>
          {' · '}
          {formatResolutionReference(resolved?.settings_resolution_id ?? resolved?.srlv, t)}
        </div>
      </details>
    </section>
  );
}

function MobileShellPreview() {
  const { t, fmtNumber } = useI18n();
  const { data: visibility } = useResolveMobilePolicy('mobile_visibility_policy');
  const { data: safety } = useResolveMobilePolicy('driver_safety_policy');
  const visRes = visibility as PolicyResolutionShape | undefined;
  const safetyRes = safety as PolicyResolutionShape | undefined;
  const surfaces = (() => {
    const v = visRes?.value;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const surfacesUnknown = (v as Record<string, unknown>)['surfaces'];
      if (Array.isArray(surfacesUnknown)) return surfacesUnknown.filter(Boolean) as string[];
    }
    return [] as string[];
  })();
  const lockKph = (() => {
    const v = safetyRes?.value;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const entry = (v as Record<string, unknown>)['lock_threshold_kph'];
      if (typeof entry === 'number') return entry;
    }
    return null;
  })();

  return (
    <div className="mobile-preview" style={{ display: 'flex', flexDirection: 'column', gap: '12px', alignItems: 'center' }}>
      <h2 className="eyebrow" style={{ margin: 0 }}>{t('platformMobilePolicy.mobileShellPreview.resolvedViewPreview')}</h2>
      <div
        style={{
          width: 'min(280px, 100%)',
          minHeight: '480px',
          background: 'var(--paper-3)',
          border: '1px solid var(--line-strong)',
          borderRadius: '24px',
          padding: '20px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: '8px',
        }}
      >
        <div
          style={{
            fontFamily: 'var(--font-display)',
            fontWeight: 600,
            fontSize: '15px',
            letterSpacing: '-0.012em',
            textAlign: 'center',
          }}
        >
          {t('platformMobilePolicy.mobileShellPreview.fieldOps')}
        </div>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '12px' }}>
          {surfaces.length === 0 ? (
            <div className="mono" style={{ fontSize: '10.5px', color: 'var(--ink-3)', textAlign: 'center' }}>
              {t('platformMobilePolicy.mobileShellPreview.noSurfacesResolved')}
            </div>
          ) : (
            surfaces.map((s) => (
              <div
                key={s}
                className="card"
                style={{ padding: '8px 10px', textAlign: 'center', fontWeight: 500 }}
              >
                <bdi>{settingValueText(s, t)}</bdi>
              </div>
            ))
          )}
        </div>
        <div style={{ fontSize: '9.5px', color: 'var(--ink-3)', textAlign: 'center', marginTop: '8px' }}>
          {lockKph != null ? fill(t('platformMobilePolicy.mobileShellPreview.lockThresholdKphDriver'), { lockKph: fmtNumber(lockKph) }) : t('platformMobilePolicy.mobileShellPreview.driverSafetyPolicyPending')}
        </div>
      </div>
      <p className="state__hint" style={{ textAlign: 'center', maxWidth: '300px' }}>
        {t('platformMobilePolicy.mobileShellPreview.simulatedFieldopsShell')}
      </p>
    </div>
  );
}

export function MobilePolicyModule() {
  const { t, fmtNumber } = useI18n();
  const deviceTableColumns = useMemo(() => deviceColumns(t), [t]);
  const canRead = useCapability(CAP.SETTINGS_READ);
  const canReadDevices = useCapability(CAP.USER_DEVICES_READ);
  const { scope } = useIdentity();
  const tenantId = scope.tenant?.id ?? '';
  const [activeTab, setActiveTab] = useState<'policies' | 'devices'>('policies');
  const [selectedPolicy, setSelectedPolicy] = useState<string>(POLICY_GROUPS[0].policies[0]);
  // On a phone the policy opens under the list, so take the reader to it.
  const listRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const showDetail = () => {
    const detail = detailRef.current;
    if (!detail || !listRef.current || detail.offsetTop <= listRef.current.offsetTop) return;
    detail.focus({ preventScroll: true });
    detail.scrollIntoView({ block: 'start' });
  };

  // W39 PLATFORM closure — consume canonical paired projection view
  // `public.v_user_device_summary` (supabase/migrations/
  // 202604303100_v_user_device_summary.sql) for top-level `model` /
  // `attestation_status` / `attestation_trusted_at` projections, eliminating
  // the long-standing metadata-helper bridge. SSOT remains user_devices;
  // resolver helpers (modelOf / attestationStatusOf) prefer the
  // top-level projection columns, falling back to metadata jsonb for
  // back-compat with legacy seed rows.
  const devicesQuery = useResourceList<DeviceRow>(
    'user_device_summary',
    undefined,
    { enabled: canRead && canReadDevices },
  );
  const modal = useModal();

  const [attestationFilter, setAttestationFilter] = useState<AttestationFilter>('all');
  // W50 — Resolve filter chips from canonical `mobile_attestation_status`
  // lookup (no hardcoded status array). `'all'` sentinel prepends the
  // canonical values so the "show all" chip always exists; if the canonical
  // lookup is missing, the chip toolbar surfaces a `<StateView kind="error"/>`
  // instead of degrading silently to an empty filter set.
  const attestationFilters = useMemo<string[]>(() => {
    const rows = (getLookups('mobile_attestation_status') ?? []) as Array<{ value: string }>;
    return ['all', ...rows.map((r) => r.value)];
  }, []);
  const filteredDevices = useMemo(() => {
    const rows = devicesQuery.data?.rows ?? [];
    if (attestationFilter === 'all') return rows;
    if (attestationFilter === 'revoked') return rows.filter((d) => isDeviceRevoked(d));
    // W14-7 — read canonical projection (metadata.attestation.status) instead
    // of the dropped top-level FE alias `attestation_status`.
    return rows.filter((d) => !isDeviceRevoked(d) && (attestationStatusOf(d) ?? '').toLowerCase() === attestationFilter);
  }, [devicesQuery.data, attestationFilter]);

  const onRevoke = (row: DeviceRow) => {
    const deviceId = String(row.device_id ?? row.device_identifier_sha256 ?? row.id);
    modal.open({
      title: fill(t('platformMobilePolicy.mobilePolicyModule.revokeDevice'), { deviceId: String(deviceId) }),
      body: <DeviceRevokeForm row={row} onClose={() => modal.close()} />,
    });
  };

  const openRequestChange = (category: string) => {
    modal.open({
      title: fill(t('platformMobilePolicy.mobilePolicyModule.requestChange'), { label: settingName(category, t) }),
      body: (
        <PolicyChangeForm
          category={category}
          onClose={() => modal.close()}
        />
      ),
    });
  };

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="mobilePolicy"
          eyebrow={t('platformMobilePolicy.mobilePolicyModule.platform')}
          titleAccent={t('platformMobilePolicy.mobilePolicyModule.titleAccent')}
          titlePlain={t('platformMobilePolicy.mobilePolicyModule.titlePlain')}
        pills={[<ScopePill key="tenant" scopeType="tenant" scopeId={tenantId} />] as ReactNode[]}
        />
        <StateView
          kind="denied"
          capability={CAP.SETTINGS_READ}
          hint={t('platformMobilePolicy.mobilePolicyModule.youDoNotHave')}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="mobilePolicy"
        eyebrow={t('platformMobilePolicy.mobilePolicyModule.platform')}
        titleAccent={t('platformMobilePolicy.mobilePolicyModule.titleAccent')}
        titlePlain={t('platformMobilePolicy.mobilePolicyModule.titlePlain')}
        pills={[<ScopePill key="tenant" scopeType="tenant" scopeId={tenantId} />] as ReactNode[]}
        actions={[
          <a
            key="history"
            className="btn btn--ghost"
            href={`/insights/resolutions?category=${encodeURIComponent(selectedPolicy)}`}
          >
            <Icon name="history" size={12} />
            <span>{t('platformMobilePolicy.mobilePolicyModule.history')}</span>
          </a>,
        ]}
      />

      <ModuleTabs
        idPrefix="mobile-policy"
        label={t('platformMobilePolicy.mobilePolicyModule.titleAccent')}
        active={activeTab}
        onChange={setActiveTab}
        tabs={[
          { key: 'policies', label: t('platformMobilePolicy.mobilePolicyModule.policies'), count: POLICY_COUNT },
          {
            key: 'devices',
            label: t('platformMobilePolicy.mobilePolicyModule.devices'),
            count: canReadDevices ? devicesQuery.data?.rows?.length : undefined,
          },
        ]}
      />

      <ModuleTabPanel idPrefix="mobile-policy" active={activeTab}>
      {activeTab === 'policies' ? (
        // Three panes when there is room; they stack on a phone.
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'stretch' }}>
          <nav
            ref={listRef}
            aria-label={t('platformMobilePolicy.mobilePolicyModule.policies')}
            style={{ flex: '1 1 220px', maxWidth: '100%', borderInlineEnd: '1px solid var(--line)', paddingBottom: '12px' }}
          >
            {POLICY_GROUPS.map((group) => (
              <div key={group.key}>
                <div className="section-eyebrow">{t(`platformMobilePolicy.policyGroup.${group.key}`)}</div>
                {group.policies.map((category) => {
                  const isActive = category === selectedPolicy;
                  return (
                    <button
                      key={category}
                      type="button"
                      className="nav-item"
                      aria-current={isActive ? 'true' : undefined}
                      style={{
                        width: 'calc(100% - 16px)',
                        margin: '0 8px',
                        textAlign: 'start',
                        background: isActive ? 'var(--accent-soft)' : 'transparent',
                        color: isActive ? 'var(--accent-ink)' : 'var(--ink-2)',
                      }}
                      onClick={() => {
                        setSelectedPolicy(category);
                        showDetail();
                      }}
                      data-testid={`policy-nav-${category}`}
                    >
                      {settingName(category, t)}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
          <div
            ref={detailRef}
            tabIndex={-1}
            style={{ flex: '999 1 min(100%, 380px)', minWidth: 0, padding: '16px', outline: 'none' }}
          >
            <PolicyCard
              key={selectedPolicy}
              category={selectedPolicy}
              scope={scope}
              onRequestChange={() => openRequestChange(selectedPolicy)}
            />
          </div>
          <div style={{ flex: '1 1 300px', maxWidth: '100%', background: 'var(--paper)', padding: '16px' }}>
            <MobileShellPreview />
          </div>
        </div>
      ) : (
        <div style={{ padding: '0 16px 16px' }}>
          {!canReadDevices ? (
            <StateView
              kind="denied"
              capability={CAP.USER_DEVICES_READ}
              hint={t('platformMobilePolicy.mobilePolicyModule.youDoNotHave2')}
            />
          ) : attestationFilters.length <= 1 ? (
            <StateView
              kind="error"
              hint={t('platformMobilePolicy.mobilePolicyModule.mobileAttestationStatusOptions')}
            />
          ) : (
            <div className="dt-toolbar" style={{ marginBottom: '6px' }}>
              <span className="eyebrow">{t('platformMobilePolicy.mobilePolicyModule.attestationFilter')}</span>
              {attestationFilters.map((f) => (
                <button
                  key={f}
                  type="button"
                  aria-pressed={attestationFilter === f}
                  className={`dt-tb-view-tab ${attestationFilter === f ? 'is-active' : ''}`}
                  style={attestationFilter === f ? { background: 'var(--accent-soft)', color: 'var(--accent-ink)' } : undefined}
                  onClick={() => setAttestationFilter(f)}
                  data-testid={`attestation-filter-${f}`}
                >
                  {f === 'all' ? t('platformMobilePolicy.deviceCheck.all') : attestationLabel(f, t)}
                </button>
              ))}
              <span className="dt-tb-spacer" />
              <span className="dt-tb-count mono">{`${fmtNumber(filteredDevices.length)}/${fmtNumber(devicesQuery.data?.rows?.length ?? 0)}`}</span>
            </div>
          )}
          {canReadDevices ? devicesQuery.isLoading ? (
            <StateView kind="loading" />
          ) : devicesQuery.isError ? (
            <StateView
              kind="error"
              title={t('platformMobilePolicy.mobilePolicyModule.deviceActivityUnavailable')}
              hint={(devicesQuery.error as Error | undefined)?.message ?? t('platformMobilePolicy.mobilePolicyModule.theDeviceRegistryCould')}
            />
          ) : (
            <DataTable<DeviceRow>
              columns={deviceTableColumns}
              rows={filteredDevices}
              viewKey="user_devices"
              entityKind="user_devices"
              rowActions={[
                {
                  label: t('platformMobilePolicy.mobilePolicyModule.revokeDevice2'),
                  icon: 'lock',
                  kind: 'danger',
                  capability: CAP.USER_DEVICES_WRITE,
                  disabled: (r) => isDeviceRevoked(r),
                  disabledReason: t('platformMobilePolicy.helpers.deviceAlreadyRevoked'),
                  onClick: (r) => onRevoke(r),
                },
              ]}
            />
          ) : null}
        </div>
      )}
      </ModuleTabPanel>

      {modal.node}
    </div>
  );
}
