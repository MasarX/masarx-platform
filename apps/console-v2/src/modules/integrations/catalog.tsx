// integrations/catalog.tsx — Plugin catalog (list or cards).
// Ports apps/console/demo-v2/assets/js/modules/int-catalog.js to TypeScript/React.
// Backed by: integration_plugins + integration_plugin_versions.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { ScopePill } from '@/components/ScopePill';
import { StateView } from '@/components/StateView';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import { pushToast } from '@/components/toastStore';
import {
  useResourceList,
  useResource,
  useInstallIntegrationPlugin,
  useUninstallIntegrationPlugin,
  // Wave 9 W9-2 (CLAIM-INTEGRATIONS REVISION 36% — W7 audit P0 #4): missing
  // 4 lifecycle transitions wired into catalog drawer footer.
  useSubmitIntegrationPlugin,
  useApproveIntegrationPlugin,
  useActivateIntegrationPlugin,
  useDeactivateIntegrationPlugin,
  useSetIntegrationPluginBinding,
} from '@/lib/queries';
import { useIdentity, useCapability } from '@/lib/identity';
import * as api from '@/lib/api';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import { stashExternalIntakeSourceToken } from '@/lib/external-intake-token-handoff';
import type { ChipKind } from '@/components/Chip';
import {
  displayRedactedIntegrationJson,
  isRedactedIntegrationSecret,
} from './secret-redaction';
import { fill, fillNodes, useI18n } from '@/lib/i18n';
import { humanizeToken } from '@/lib/display-text';
import { CountTabs } from './CountTabs';
import { useCatalogWord } from './_catalog-words';
import { KvGrid } from '@/components/KvGrid';
import { PanelTabs } from './PanelTabs';
import { byHealth, readCatalogView, saveCatalogView, type CatalogView } from './_plugin-catalog-view';
import {
  PluginCatalogCards,
  PluginCatalogList,
  PluginStatusChip,
  PluginVersionRowChip,
  type CatalogItem,
} from './PluginCatalogViews';

type I18n = ReturnType<typeof useI18n>;

type LookupOption = ReturnType<typeof api.getLookups>[number];

// W18-4 schema-drift closure (see __audit__/SCHEMA-DRIFT/INTEGRATIONS.md §7):
// Canonical SSOT is `public.integration_plugins`
// (supabase/migrations/202602220010_integration_plugin_control_plane_v1.sql:445-468)
// which has columns: id, organization_id, plugin_key, name, description,
// plugin_kind, status, rollout_tier, reusable_within_tenant, base_plugin_id,
// active_version_id, managed_by, metadata, created_by, updated_by,
// created_at, updated_at.
//   • RENAMED: kind -> plugin_kind (canonical column name).
//   • PROJECTION: vendor resolves from `metadata.vendor`; retained as
//     optional derived UI field (catalog card sub-line render).
//   • PROJECTION: version is a display alias for the canonical
//     `integration_plugin_versions.version_no` joined via
//     `active_version_id`; retained as optional derived UI field.
//   • PROJECTION: health / last_event_at / events_24h are aggregates over
//     `provider_health_logs` + `webhook_inbox`; retained as optional
//     derived UI fields for the catalog card stats. Production resolves
//     through paired aggregation projections.
//   • PROJECTION: binding resolves from
//     `integration_plugin_versions.workflow_binding` jsonb; retained as
//     optional derived UI field.
interface IntegrationPlugin extends Record<string, unknown> {
  id: string;
  // SSOT: integration_plugins.name (canonical column).
  name: string;
  // SSOT: derived projection (`metadata.vendor`); not a top-level column.
  vendor?: string;
  // SSOT: derived projection (integration_plugin_versions.version_no via active_version_id join).
  version?: string;
  // SSOT: integration_plugins.status (canonical column).
  status: string;
  // SSOT: derived projection (rolling aggregate over provider_health_logs).
  health?: number | null;
  // SSOT: derived projection (MAX(webhook_inbox.created_at) per plugin).
  last_event_at?: string;
  // SSOT: derived projection (COUNT(webhook_inbox) over rolling 24h).
  events_24h?: number;
  // SSOT: integration_plugins.plugin_kind (canonical column).
  plugin_kind: string;
  // SSOT: derived projection (integration_plugin_versions.workflow_binding jsonb).
  binding?: string;
  // SSOT: integration_plugins.active_version_id (canonical column).
  active_version_id?: string | null;
}

/**
 * W27 — Canonical projection from `public.v_integration_plugin_directory`
 * (supabase/migrations/202604302540_v_integration_plugin_directory.sql).
 * Surfaces vendor (metadata.vendor; closes W18-4 §7 deferral), version_label
 * (active version display), version_count, latest_version_no/status,
 * active_version_status, binding/active/install counts, has_active_version,
 * is_pending_review without duplicating them onto the canonical row interface.
 * Production swap stays a single `getSupabaseClient()` branch in
 * `data-source.ts:ui_list_resource_v1('integration_plugin_directory')`.
 */
interface IntegrationPluginDirectoryRow extends Record<string, unknown> {
  id: string;
  vendor?: string | null;
  version_label?: string | null;
  active_version_status?: string | null;
  version_count?: number;
  latest_version_no?: number | null;
  latest_version_status?: string | null;
  binding_count?: number;
  install_count?: number;
  active_binding_count?: number;
  has_active_version?: boolean;
  is_pending_review?: boolean;
}

interface ManualDraftFormValues {
  pluginName: string;
  vendor: string;
  pluginKind: string;
  sourceType: string;
  authMode: string;
}

interface ManualDraftReadback {
  pluginId: string | null;
  pluginVersionId: string | null;
  name: string;
  vendor: string;
  pluginKind: string;
  sourceType: string;
  authMode: string;
  status: string | null;
  visibleInCatalog: boolean;
  visibleInDirectory: boolean;
  directoryStatus: string | null;
}

function pickStringValue(source: unknown, keys: string[]): string | null {
  if (!source || typeof source !== 'object') return null;
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return null;
}

function defaultLookupValue(options: LookupOption[]) {
  return options.find((option) => option.is_default)?.value ?? options[0]?.value ?? '';
}

function normalizeLookupOptions(options: LookupOption[]) {
  return [...options]
    .filter((option) => option.value)
    .sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999) || a.label.localeCompare(b.label));
}

function lookupLabel(options: LookupOption[], value: string) {
  return options.find((option) => option.value === value)?.label ?? value;
}

function manualDraftReadbackFromOutcome(
  outcome: Record<string, unknown>,
  values: ManualDraftFormValues,
): ManualDraftReadback {
  return {
    pluginId: pickStringValue(outcome, ['integration_plugin_id', 'plugin_id', 'id']),
    pluginVersionId: pickStringValue(outcome, [
      'integration_plugin_version_id',
      'plugin_version_id',
      'version_id',
    ]),
    name: pickStringValue(outcome, ['plugin_name', 'name']) ?? values.pluginName,
    vendor: pickStringValue(outcome, ['vendor']) ?? values.vendor,
    pluginKind: pickStringValue(outcome, ['plugin_kind', 'kind']) ?? values.pluginKind,
    sourceType: pickStringValue(outcome, ['source_type']) ?? values.sourceType,
    authMode:
      pickStringValue(outcome, ['auth_mode'])
      ?? pickStringValue(outcome.inbound_config, ['auth_mode'])
      ?? values.authMode,
    status: pickStringValue(outcome, ['status']),
    visibleInCatalog: false,
    visibleInDirectory: false,
    directoryStatus: null,
  };
}

function ManualIntegrationDraftModal({
  pluginKindOptions,
  sourceTypeOptions,
  authModeOptions,
  defaultPluginKind,
  defaultSourceType,
  defaultAuthMode,
  onCancel,
  onCreate,
}: {
  pluginKindOptions: LookupOption[];
  sourceTypeOptions: LookupOption[];
  authModeOptions: LookupOption[];
  defaultPluginKind: string;
  defaultSourceType: string;
  defaultAuthMode: string;
  onCancel: () => void;
  onCreate: (values: ManualDraftFormValues) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const word = useCatalogWord();
  const [pluginName, setPluginName] = useState('');
  const [vendor, setVendor] = useState('');
  const [pluginKind, setPluginKind] = useState(defaultPluginKind);
  const [authMode, setAuthMode] = useState(defaultAuthMode);
  const [busy, setBusy] = useState(false);
  const sourceType = defaultSourceType;
  const canCreate =
    !busy
    && !!pluginKind
    && !!sourceType
    && !!authMode
    && (!!pluginName.trim() || !!vendor.trim());

  async function submitDraft() {
    if (!canCreate) {
      pushToast(t('integrationsCatalog.manualIntegrationDraftModal.displayNameOrVendor'), 'warn');
      return;
    }
    setBusy(true);
    const created = await onCreate({
      pluginName: pluginName.trim(),
      vendor: vendor.trim(),
      pluginKind,
      sourceType,
      authMode,
    });
    if (created) {
      onCancel();
      return;
    }
    setBusy(false);
  }

  return (
    <div>
      <p className="state__hint">
        {t('integrationsCatalog.manualIntegrationDraftModal.registersANewProvider')}
      </p>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '120px 1fr',
          gap: '8px',
          alignItems: 'center',
          padding: '0 4px',
        }}
      >
        <label className="mono" htmlFor="manual-plugin-name">{t('integrationsCatalog.manualIntegrationDraftModal.displayName')}</label>
        <input
          id="manual-plugin-name"
          className="dt-inline-input"
          placeholder={t('integrationsCatalog.manualIntegrationDraftModal.eGExamplecourierKsa')}
          value={pluginName}
          onChange={(e) => setPluginName(e.target.value)}
        />
        <label className="mono" htmlFor="manual-plugin-vendor">{t('integrationsCatalog.manualIntegrationDraftModal.vendor')}</label>
        <input
          id="manual-plugin-vendor"
          className="dt-inline-input"
          placeholder={t('integrationsCatalog.manualIntegrationDraftModal.eGExamplecourierKsa')}
          value={vendor}
          onChange={(e) => setVendor(e.target.value)}
        />
        <label className="mono" htmlFor="manual-plugin-kind">{t('integrationsCatalog.manualIntegrationDraftModal.kind')}</label>
        <select
          id="manual-plugin-kind"
          className="dt-inline-input"
          value={pluginKind}
          onChange={(e) => setPluginKind(e.target.value)}
        >
          {pluginKindOptions.map((k) => (
            <option key={k.value} value={k.value}>
              {word(k.value, k.label ?? k.value)}
            </option>
          ))}
        </select>
        <label className="mono" htmlFor="manual-plugin-source">{t('integrationsCatalog.manualIntegrationDraftModal.draftSource')}</label>
        <input
          id="manual-plugin-source"
          className="dt-inline-input"
          readOnly
          value={word(sourceType, lookupLabel(sourceTypeOptions, sourceType))}
        />
        <label className="mono" htmlFor="manual-plugin-auth">{t('integrationsCatalog.manualIntegrationDraftModal.auth')}</label>
        <select
          id="manual-plugin-auth"
          className="dt-inline-input"
          value={authMode}
          onChange={(e) => setAuthMode(e.target.value)}
        >
          {authModeOptions.map((a) => (
            <option key={a.value} value={a.value}>
              {word(a.value, a.label ?? a.value)}
            </option>
          ))}
        </select>
      </div>
      <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' }}>
        <Button label={t('integrationsCatalog.manualIntegrationDraftModal.cancel')} kind="ghost" disabled={busy} onClick={onCancel} />
        <Button
          label={busy ? t('integrationsCatalog.manualIntegrationDraftModal.creating') : t('integrationsCatalog.manualIntegrationDraftModal.create')}
          kind="primary"
          capability={CAP.INTEGRATION_PLUGINS_WRITE}
          disabled={!canCreate}
          onClick={() => void submitDraft()}
        />
      </div>
    </div>
  );
}

// W19-4 schema-drift closure (see __audit__/SCHEMA-DRIFT/INTEGRATIONS.md §8):
// Canonical SSOT is `public.integration_plugin_versions`
// (supabase/migrations/202602220010_integration_plugin_control_plane_v1.sql:475-508)
// which has columns: id, plugin_id, organization_id, version_no (INTEGER),
// status, source_type, source_payload, ..., submitted_at, submitted_by,
// approved_at, approved_by, activated_at, activated_by, ..., created_by,
// updated_by, created_at, updated_at.
//   • RENAMED: created_by -> submitted_by (canonical column for "who submitted
//     this version for approval"). Both `created_by` and `submitted_by` exist
//     on the canonical table, but the version-history surface is semantically
//     about submission, not row creation.
//   • PROJECTION: `version` is retained as the FE display label (e.g.
//     'v3.4.1'). Canonical column is `version_no INTEGER`; the display
//     label resolution lands when the projection RPC exposes a derived
//     `version_label` column. For now the FE seed populates the display
//     string directly.
interface IntegrationPluginVersion extends Record<string, unknown> {
  id: string;
  plugin_id: string;
  /** Display label (e.g. 'v3.4.1'). Canonical column is `version_no INTEGER`;
   *  derivation lands when the projection RPC exposes a `version_label`. */
  version: string;
  version_no?: number | string | null;
  status: string;
  created_at: string;
  /** SSOT: integration_plugin_versions.submitted_by (canonical column;
   *  W19-4 rename from `created_by`). Resolves to the user UUID who
   *  submitted this version for approval. */
  submitted_by?: string;
}

interface IntegrationPluginValidationRun extends Record<string, unknown> {
  id: string;
  plugin_version_id: string;
  run_type: string;
  status: string;
  sandbox_mode?: boolean;
  correlation_id?: string | null;
  evidence_hash?: string | null;
  error_message?: string | null;
  created_at: string;
  completed_at?: string | null;
}

interface IntegrationPluginApprovalEvent extends Record<string, unknown> {
  id: string;
  plugin_version_id: string;
  action: string;
  actor_user_id?: string | null;
  reason?: string | null;
  diff_hash?: string | null;
  artifact_hash?: string | null;
  created_at: string;
}

interface IntegrationPluginBinding extends Record<string, unknown> {
  id: string;
  plugin_version_id: string;
  scope_type?: string | null;
  scope_id?: string | null;
  binding_type?: string | null;
  runtime_resource_type?: string | null;
  runtime_resource_id?: string | null;
  enabled?: boolean | null;
  activation_payload?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  created_at?: string | null;
  updated_at?: string | null;
}

type PluginLifecycleScope = { scope_type: string; scope_id: string | null };

function resolvePluginBindingScope(
  bindingRows: IntegrationPluginBinding[],
  fallback: PluginLifecycleScope,
): PluginLifecycleScope {
  const scopedBinding = bindingRows.find((binding) =>
    typeof binding.scope_type === 'string'
    && binding.scope_type.trim()
    && typeof binding.scope_id === 'string'
    && binding.scope_id.trim(),
  ) ?? bindingRows.find((binding) =>
    typeof binding.scope_type === 'string' && binding.scope_type.trim(),
  );
  if (!scopedBinding) return fallback;
  return {
    scope_type: String(scopedBinding.scope_type).trim(),
    scope_id: typeof scopedBinding.scope_id === 'string' && scopedBinding.scope_id.trim()
      ? scopedBinding.scope_id.trim()
      : null,
  };
}

function runtimeBindingResourceType(row: IntegrationPluginBinding | null | undefined): string {
  return String(row?.runtime_resource_type ?? '').trim().toLowerCase();
}

function isApiRouteRuntimeBinding(row: IntegrationPluginBinding | null | undefined): boolean {
  const type = runtimeBindingResourceType(row);
  return type === 'api_route' || type === 'api_routes';
}

function isWebhookSourceRuntimeBinding(row: IntegrationPluginBinding | null | undefined): boolean {
  const type = runtimeBindingResourceType(row);
  return type === 'webhook_source' || type === 'webhook_sources';
}

function runtimeBindingPayloadText(
  row: IntegrationPluginBinding | null | undefined,
  key: string,
): string {
  const value = row?.activation_payload?.[key];
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return isRedactedIntegrationSecret(trimmed) ? '' : trimmed;
}

function runtimeBindingConfigPreview(binding: IntegrationPluginBinding): string {
  return displayRedactedIntegrationJson({
    activation_payload: binding.activation_payload ?? {},
    metadata: binding.metadata ?? {},
  });
}

function runtimeSourceTokenBindingForApiRoute(
  bindings: IntegrationPluginBinding[],
  apiRouteBinding: IntegrationPluginBinding,
): IntegrationPluginBinding | null {
  return bindings.find((binding) =>
    binding.plugin_version_id === apiRouteBinding.plugin_version_id
    && isWebhookSourceRuntimeBinding(binding)
    && binding.enabled !== false
    && typeof binding.runtime_resource_id === 'string'
    && binding.runtime_resource_id.trim()
    && runtimeBindingPayloadText(binding, 'issued_token'),
  ) ?? bindings.find((binding) =>
    isWebhookSourceRuntimeBinding(binding)
    && binding.enabled !== false
    && typeof binding.runtime_resource_id === 'string'
    && binding.runtime_resource_id.trim()
    && runtimeBindingPayloadText(binding, 'issued_token'),
  ) ?? null;
}

function LookupChip({
  category,
  value,
}: {
  category: string;
  value?: string | null;
}) {
  const word = useCatalogWord();
  if (!value) return <Chip label="-" kind="neutral" size="xs" />;
  const row = lookupRow(category, value);
  return (
    <Chip
      label={word(value, row?.label ?? humanizeToken(value))}
      kind={(row?.tone as ChipKind | undefined) ?? 'neutral'}
      size="xs"
    />
  );
}

function AuditTime({ value }: { value?: string | null }) {
  const { fmtDateTime } = useI18n();
  return value ? <bdi>{fmtDateTime(value)}</bdi> : <>—</>;
}

function hashPreview(value?: string | null): string {
  if (!value) return '-';
  return value.length > 16 ? `${value.slice(0, 12)}...` : value;
}

function pluginKindLabel(value: string | null | undefined, word: ReturnType<typeof useCatalogWord>): string {
  if (!value) return '—';
  return word(value, lookupRow('integration_plugin_kind', value)?.label ?? value);
}

function formatRuntimeBindingSummary(
  activeCount: number,
  totalCount: number,
  tCount: I18n['tCount'],
  fmtNumber: I18n['fmtNumber'],
): string | null {
  if (totalCount <= 0) return null;
  return fill(tCount('integrationsCatalog.pluginDrawerBody.runtimeBindingSummary', totalCount), {
    ok: fmtNumber(activeCount),
  });
}

const EMPTY_PLUGIN_BINDING_LABELS = new Set(['-', '\u2014', '\u00e2\u20ac\u201d']);

function normalizePluginBindingLabel(pluginBinding?: string | null): string | null {
  const trimmed = pluginBinding?.trim();
  if (!trimmed || EMPTY_PLUGIN_BINDING_LABELS.has(trimmed)) return null;
  return trimmed;
}

function formatPluginBindingLabel(
  pluginBinding: string | null | undefined,
  activeRuntimeBindingCount: number,
  runtimeBindingCount: number,
  tCount: I18n['tCount'],
  fmtNumber: I18n['fmtNumber'],
): string {
  return normalizePluginBindingLabel(pluginBinding)
    || formatRuntimeBindingSummary(activeRuntimeBindingCount, runtimeBindingCount, tCount, fmtNumber)
    || '-';
}

function sortPluginVersions(versions: IntegrationPluginVersion[]): IntegrationPluginVersion[] {
  return [...versions].sort((a, b) => {
    const aVersion = Number(a.version_no ?? 0);
    const bVersion = Number(b.version_no ?? 0);
    if (Number.isFinite(aVersion) && Number.isFinite(bVersion) && aVersion !== bVersion) {
      return bVersion - aVersion;
    }
    return Date.parse(b.created_at) - Date.parse(a.created_at);
  });
}

function pluginVersionDisplay(version: IntegrationPluginVersion | null | undefined): string {
  if (!version) return '-';
  const versionNo = Number(version.version_no);
  if (Number.isFinite(versionNo) && versionNo > 0) return `v${versionNo}`;
  return version.version || version.id;
}

function resolveRollbackTargetVersion(
  plugin: IntegrationPlugin,
  versions: IntegrationPluginVersion[],
  bindings: IntegrationPluginBinding[],
): IntegrationPluginVersion | null {
  if (!plugin.active_version_id) return null;
  const reusableVersionIds = new Set(
    bindings
      .filter((binding) =>
        typeof binding.plugin_version_id === 'string'
        && typeof binding.scope_type === 'string'
        && binding.scope_type.trim()
        && typeof binding.scope_id === 'string'
        && binding.scope_id.trim(),
      )
      .map((binding) => binding.plugin_version_id),
  );
  return versions.find((version) =>
    version.id !== plugin.active_version_id && reusableVersionIds.has(version.id),
  ) ?? null;
}

function AuditMetaRow({ label, value }: { label: string; value?: ReactNode }) {
  if (value === undefined || value === null || value === '') return null;
  return (
    <div style={{ fontSize: '11px', color: 'var(--ink-3)', overflowWrap: 'anywhere' }}>
      {label}: {typeof value === 'string' ? <bdi className="mono">{value}</bdi> : value}
    </div>
  );
}

function PluginAuditTrail({
  validationRuns,
  approvalEvents,
}: {
  validationRuns: IntegrationPluginValidationRun[];
  approvalEvents: IntegrationPluginApprovalEvent[];
}) {
  const { t } = useI18n();
  if (!validationRuns.length && !approvalEvents.length) return null;

  return (
    <div data-testid="plugin-audit-trail">
      {validationRuns.length ? (
        <>
          <h4 className="eyebrow" style={{ marginTop: '14px' }}>
            {t('integrationsCatalog.pluginAuditTrail.validationHistory')}
          </h4>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {validationRuns.map((run) => (
              <div key={run.id} className="card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <LookupChip
                    category="integration_plugin_validation_type"
                    value={run.run_type}
                  />
                  <LookupChip
                    category="integration_plugin_run_status"
                    value={run.status}
                  />
                  <div style={{ flex: 1 }} />
                  <span className="mono" style={{ fontSize: '10.5px', color: 'var(--ink-3)' }}>
                    <AuditTime value={run.created_at} />
                  </span>
                </div>
                <div style={{ marginTop: '6px', display: 'grid', gap: '2px' }}>
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.validationReference')} value={run.id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.versionReference')} value={run.plugin_version_id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.requestReference')} value={run.correlation_id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.completed')} value={run.completed_at ? <AuditTime value={run.completed_at} /> : null} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.reviewNote')} value={run.error_message} />
                </div>
              </div>
            ))}
          </div>
        </>
      ) : null}

      {approvalEvents.length ? (
        <>
          <h4 className="eyebrow" style={{ marginTop: '14px' }}>
            {t('integrationsCatalog.pluginAuditTrail.approvalHistory')}
          </h4>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {approvalEvents.map((event) => (
              <div key={event.id} className="card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <LookupChip
                    category="integration_plugin_approval_action"
                    value={event.action}
                  />
                  <div style={{ flex: 1 }} />
                  <span className="mono" style={{ fontSize: '10.5px', color: 'var(--ink-3)' }}>
                    <AuditTime value={event.created_at} />
                  </span>
                </div>
                <div style={{ marginTop: '6px', display: 'grid', gap: '2px' }}>
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.decisionReference')} value={event.id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.versionReference')} value={event.plugin_version_id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.handledBy')} value={event.actor_user_id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginAuditTrail.reason')} value={event.reason} />
                </div>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </div>
  );
}

type PluginExportHandoffReadback = api.IntegrationPluginExportHandoffResult;

function handoffText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function redactHandoffText(value: unknown, token?: string | null): string | null {
  const raw = handoffText(value);
  if (!raw) return null;
  let redacted = raw;
  if (token && token !== '{{TOKEN}}') {
    redacted = redacted.split(token).join('redacted-token');
  }
  return redacted
    .replace(/Bearer\s+[^"'\s]+/gi, 'Bearer redacted-token')
    .replace(/\/t\/[^/"'\s]+/gi, '/t/redacted-token');
}

function integrationPluginHandoffBaseUrl(): string | null {
  const baseUrl = typeof import.meta.env.VITE_SUPABASE_URL === 'string'
    ? import.meta.env.VITE_SUPABASE_URL.trim().replace(/\/+$/, '')
    : '';
  return baseUrl || null;
}

function PluginExportHandoffCard({
  handoff,
}: {
  handoff: PluginExportHandoffReadback;
}) {
  const { t } = useI18n();
  const token = handoffText(handoff.token);
  const endpoint = redactHandoffText(handoff.endpoint, token) ?? '-';
  const sampleCurl = redactHandoffText(handoff.sample_curl, token);
  const instructions = Array.isArray(handoff.instructions)
    ? handoff.instructions
      .map((item) => redactHandoffText(item, token))
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  return (
    <div
      className="card"
      data-testid="plugin-export-handoff-readback"
      style={{ marginTop: '12px', padding: '10px 12px' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <Chip label={t('integrationsCatalog.pluginExportHandoffCard.exportHandoffReady')} kind="good" size="xs" />
        <span style={{ fontSize: '10.5px', color: 'var(--ink-3)' }}>
          {t('integrationsCatalog.pluginExportHandoffCard.instructionsReady')}
        </span>
        {handoff.method ? (
          <span style={{ fontSize: '10.5px', color: 'var(--ink-3)' }}>
            {t('integrationsCatalog.pluginExportHandoffCard.requestMethodSet')}
          </span>
        ) : null}
      </div>
      <div style={{ marginTop: '8px', display: 'grid', gap: '3px' }}>
        <AuditMetaRow label={t('integrationsCatalog.pluginExportHandoffCard.exportSetupConfirmed')} value={t('integrationsCatalog.pluginExportHandoffCard.ready')} />
        <AuditMetaRow label={t('integrationsCatalog.pluginExportHandoffCard.integrationReference')} value={handoff.plugin_id} />
        <AuditMetaRow label={t('integrationsCatalog.pluginExportHandoffCard.versionReference')} value={handoff.plugin_version_id} />
        <AuditMetaRow label={t('integrationsCatalog.pluginExportHandoffCard.exportRequest')} value={endpoint !== '-' ? t('integrationsCatalog.pluginExportHandoffCard.configured') : t('integrationsCatalog.pluginExportHandoffCard.pendingSetup')} />
        <AuditMetaRow label={t('integrationsCatalog.pluginExportHandoffCard.token')} value={token && token !== '{{TOKEN}}' ? t('integrationsCatalog.pluginExportHandoffCard.issuedRedacted') : t('integrationsCatalog.pluginExportHandoffCard.notIssued')} />
      </div>
      {sampleCurl ? (
        <StateView
          kind="empty"
          title={t('integrationsCatalog.pluginExportHandoffCard.exportRequestPrepared')}
          hint={t('integrationsCatalog.pluginExportHandoffCard.useTheGeneratedIntegration')}
        />
      ) : null}
      {instructions.length ? (
        <div className="state__hint" style={{ marginTop: '8px' }}>
          {instructions.join(' ')}
        </div>
      ) : null}
    </div>
  );
}

interface PluginDrawerProps {
  plugin: IntegrationPlugin;
  versions: IntegrationPluginVersion[];
  validationRuns: IntegrationPluginValidationRun[];
  approvalEvents: IntegrationPluginApprovalEvent[];
  bindings: IntegrationPluginBinding[];
  lifecycleScope: PluginLifecycleScope;
  onOpenMapping: () => void;
  onRunValidation: (latest: IntegrationPluginVersion) => Promise<void>;
  onRunTest: () => void;
  onAfterBindingToggle: () => Promise<void>;
}

interface PluginBindingToggleProps {
  plugin: IntegrationPlugin;
  latest: IntegrationPluginVersion;
  latestBindings: IntegrationPluginBinding[];
  lifecycleScope: PluginLifecycleScope;
  onAfterToggle: () => Promise<void>;
}

function PluginBindingToggle({
  plugin,
  latest,
  latestBindings,
  lifecycleScope,
  onAfterToggle,
}: PluginBindingToggleProps) {
  const { t } = useI18n();
  const setPluginBinding = useSetIntegrationPluginBinding();
  const inFlightRef = useRef(false);
  const [isToggling, setIsToggling] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const enabled = latestBindings.some((binding) => binding.enabled !== false);
  const bindingScope = useMemo(
    () => resolvePluginBindingScope(latestBindings, lifecycleScope),
    [latestBindings, lifecycleScope.scope_id, lifecycleScope.scope_type],
  );

  const busy = isToggling || setPluginBinding.isPending;

  const runToggle = async () => {
    if (busy || inFlightRef.current) return;
    inFlightRef.current = true;
    setIsToggling(true);
    setStatusMessage(t('integrationsCatalog.pluginBindingToggle.updating'));
    try {
      await setPluginBinding.mutateAsync({
        plugin_version_id: latest.id,
        enabled: !enabled,
        scope_type: bindingScope.scope_type,
        scope_id: bindingScope.scope_id,
      });
      pushToast(
        fill(t(enabled ? 'integrationsCatalog.pluginBindingToggle.bindingDisabled' : 'integrationsCatalog.pluginBindingToggle.bindingEnabled'), {
          name: plugin.name,
          version: pluginVersionDisplay(latest),
        }),
        enabled ? 'warn' : 'good',
      );
      await onAfterToggle();
      setStatusMessage(null);
    } catch (err) {
      const message = (err as Error)?.message ?? '';
      setStatusMessage(fill(t('integrationsCatalog.pluginBindingToggle.setBindingFailed'), { message }));
      pushToast(fill(t('integrationsCatalog.pluginBindingToggle.setBindingFailed'), { message: String(message) }), 'danger');
    } finally {
      inFlightRef.current = false;
      setIsToggling(false);
    }
  };

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
      <Button
        label={enabled ? t('integrationsCatalog.pluginBindingToggle.disableBinding') : t('integrationsCatalog.pluginBindingToggle.enableBinding')}
        iconName={enabled ? 'lock' : 'unlock'}
        kind={enabled ? 'danger' : 'primary'}
        capability={CAP.INTEGRATION_PLUGINS_ACTIVATE}
        disabled={busy}
        onClick={() => {
          void runToggle();
        }}
      />
      {statusMessage ? (
        <span className="state__hint" role="status" style={{ margin: 0 }}>
          {statusMessage}
        </span>
      ) : null}
    </div>
  );
}

function PluginDrawerBody({
  plugin,
  versions,
  validationRuns,
  approvalEvents,
  bindings,
  lifecycleScope,
  onOpenMapping,
  onRunValidation,
  onRunTest,
  onAfterBindingToggle,
}: PluginDrawerProps) {
  const { t, tCount, fmtNumber, fmtDateTime } = useI18n();
  const word = useCatalogWord();
  const latest = versions[0] ?? null;
  const activeVersion = versions.find((version) => version.id === plugin.active_version_id) ?? null;
  const latestBindings = latest
    ? bindings.filter((binding) => binding.plugin_version_id === latest.id)
    : [];
  const latestVersionStatusRow = latest
    ? lookupRow('plugin_status', latest.status) as { metadata?: { next_actions?: string[] } } | null
    : null;
  const canToggleBinding = !!latest && (latestVersionStatusRow?.metadata?.next_actions ?? []).includes('set_binding');
  const activeRuntimeBindingCount = bindings.filter((binding) => binding.enabled !== false).length;
  const bindingLabel = formatPluginBindingLabel(
    plugin.binding,
    activeRuntimeBindingCount,
    bindings.length,
    tCount,
    fmtNumber,
  );
  const activeVersionLabel = activeVersion ? pluginVersionDisplay(activeVersion) : plugin.version || '-';
  const [exportHandoff, setExportHandoff] = useState<PluginExportHandoffReadback | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [isRunningValidation, setIsRunningValidation] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);

  async function runExportHandoff() {
    if (!activeVersion || isExporting) return;
    setIsExporting(true);
    setExportError(null);
    try {
      const baseUrl = integrationPluginHandoffBaseUrl();
      const result = await api.integration_plugin_export_handoff_v1({
        plugin_version_id: activeVersion.id,
        ...(baseUrl ? { base_url: baseUrl } : {}),
      });
      setExportHandoff(result);
      pushToast(fill(t('integrationsCatalog.pluginDrawerBody.exportHandoffReady'), { name: String(plugin.name), value: String(pluginVersionDisplay(activeVersion)) }), 'good');
    } catch (err) {
      const message = (err as Error)?.message ?? 'export handoff failed';
      setExportError(message);
      pushToast(fill(t('integrationsCatalog.pluginDrawerBody.exportHandoffFailed'), { message: String(message) }), 'danger');
    } finally {
      setIsExporting(false);
    }
  }

  async function runValidation() {
    if (!latest || isRunningValidation) return;
    setIsRunningValidation(true);
    setValidationError(null);
    try {
      await onRunValidation(latest);
    } catch (err) {
      const message = (err as Error)?.message ?? 'validation failed';
      setValidationError(message);
      pushToast(fill(t('integrationsCatalog.pluginDrawerBody.validationFailed'), { message: String(message) }), 'danger');
    } finally {
      setIsRunningValidation(false);
    }
  }

  return (
    <div>
      <PanelTabs
        label={t('integrationsCatalog.pluginDrawerBody.tabs.label')}
        tabs={[
          {
            id: 'overview',
            label: t('integrationsCatalog.pluginDrawerBody.tabs.overview'),
            panel: (
              <>
      <p className="state__hint">
        {t('integrationsCatalog.pluginDrawerBody.pluginAuthoringLivesIn')}
      </p>
      <div style={{ marginTop: '10px' }}>
        <KvGrid
          rows={[
            { key: 'vendor', label: t('integrationsCatalog.pluginDrawerBody.vendor'), value: plugin.vendor ? <bdi>{plugin.vendor}</bdi> : null },
            { key: 'version', label: t('integrationsCatalog.pluginDrawerBody.version'), value: plugin.version ? <bdi>{plugin.version}</bdi> : null },
            { key: 'kind', label: t('integrationsCatalog.pluginDrawerBody.kind'), value: pluginKindLabel(plugin.plugin_kind, word) },
            { key: 'binding', label: t('integrationsCatalog.pluginDrawerBody.binding'), value: bindingLabel },
            { key: 'status', label: t('integrationsCatalog.pluginDrawerBody.status'), value: <PluginStatusChip value={plugin.status} /> },
            { key: 'latest', label: t('integrationsCatalog.pluginDrawerBody.latestVersion'), value: latest ? <bdi>{pluginVersionDisplay(latest)}</bdi> : null },
            { key: 'latestStatus', label: t('integrationsCatalog.pluginDrawerBody.latestVersionStatus'), value: latest ? <PluginStatusChip value={latest.status} /> : null },
            { key: 'health', label: t('integrationsCatalog.pluginDrawerBody.health24h'), value: plugin.health == null ? null : <bdi>{fmtNumber(plugin.health, { style: 'percent', maximumFractionDigits: 1 })}</bdi> },
            { key: 'active', label: t('integrationsCatalog.pluginDrawerBody.activeVersion'), value: <bdi>{activeVersionLabel}</bdi> },
          ]}
        />
      </div>
              </>
            ),
          },
          {
            id: 'versions',
            label: t('integrationsCatalog.pluginDrawerBody.versionHistory'),
            panel: (
              <>
      {versions.length ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          {versions.map((v) => (
            <div
              key={v.id}
              className="card"
              style={{
                padding: '10px 12px',
                borderColor: v.id === plugin.active_version_id ? 'var(--accent)' : 'var(--line)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="mono" style={{ fontWeight: 600 }}>
                  {v.version}
                </span>
                {/* W70 (Cycle F-R-10 P2-1 closure): "active version" badge
                    sources label/tone strictly from the canonical
                    `plugin_status='active'` lookup row (no inline
                    `label="active"` literal). */}
                {v.id === plugin.active_version_id ? (
                  <PluginStatusChip value="active" />
                ) : null}
                {/* W70 (Cycle F-R-10 P2-2 closure): version-row chip renders
                    only when the canonical `plugin_status` lookup row for
                    `v.status` carries `metadata.is_chip_visible === true`
                    (e.g. `archived`). Replaces the inline
                    `v.status === 'archived'` literal compare + `<Chip
                    label="archived" />` literal label/tone. */}
                {v.id === plugin.active_version_id && v.status === 'active' ? null : (
                  <PluginVersionRowChip value={v.status} />
                )}
                <div style={{ flex: 1 }} />
                <span style={{ fontSize: '10.5px', color: 'var(--ink-3)' }}>
                  <bdi>{fmtDateTime(v.created_at, { year: 'numeric', month: 'short', day: 'numeric' })}</bdi>
                </span>
              </div>
              <div
                className="mono"
                style={{ fontSize: '10.5px', color: 'var(--ink-3)', marginTop: '4px' }}
              >
                {v.id}
              </div>
              {v.submitted_by ? (
                <div
                  style={{ fontSize: '10.5px', color: 'var(--ink-2)', marginTop: '2px' }}
                >
                  {fillNodes(t('integrationsCatalog.pluginDrawerBody.submittedBy'), { submitted_by: <bdi>{v.submitted_by}</bdi> })}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <div className="state__hint">{t('integrationsCatalog.pluginDrawerBody.noVersionHistoryIs')}</div>
      )}
              </>
            ),
          },
          {
            id: 'bindings',
            label: t('integrationsCatalog.pluginDrawerBody.runtimeBindings'),
            panel: (
              <>
      {bindings.length ? (
        <>
          {latest && canToggleBinding ? (
            <div style={{ display: 'flex', justifyContent: 'flex-start', margin: '8px 0' }}>
              <PluginBindingToggle
                plugin={plugin}
                latest={latest}
                latestBindings={latestBindings}
                lifecycleScope={lifecycleScope}
                onAfterToggle={onAfterBindingToggle}
              />
            </div>
          ) : null}
          <div
            data-testid="plugin-runtime-bindings"
            style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}
          >
            {bindings.map((binding) => (
              <div key={binding.id} className="card" style={{ padding: '10px 12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Chip
                    label={binding.enabled === false ? t('integrationsCatalog.pluginDrawerBody.disabled') : t('integrationsCatalog.pluginDrawerBody.enabled')}
                    kind={binding.enabled === false ? 'neutral' : 'good'}
                    size="xs"
                  />
                  <span className="mono" style={{ fontSize: '10.5px', color: 'var(--ink-3)' }}>
                    {binding.scope_type ?? t('integrationsCatalog.pluginDrawerBody.scope')} / {binding.binding_type ?? t('integrationsCatalog.pluginDrawerBody.binding2')}
                  </span>
                  <div style={{ flex: 1 }} />
                  <span className="mono" style={{ fontSize: '10.5px', color: 'var(--ink-3)' }}>
                    <AuditTime value={binding.updated_at ?? binding.created_at} />
                  </span>
                </div>
                <div style={{ marginTop: '6px', display: 'grid', gap: '2px' }}>
                  <AuditMetaRow label={t('integrationsCatalog.pluginDrawerBody.binding2')} value={binding.id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginDrawerBody.version2')} value={binding.plugin_version_id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginDrawerBody.scope')} value={binding.scope_id} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginDrawerBody.runtime')} value={binding.runtime_resource_type} />
                  <AuditMetaRow label={t('integrationsCatalog.pluginDrawerBody.runtimeId')} value={binding.runtime_resource_id} />
                </div>
                <pre
                  className="wf-code-block"
                  aria-label={t('integrationsCatalog.pluginDrawerBody.runtimeBindingConfig')}
                  style={{ marginTop: '8px', whiteSpace: 'pre-wrap' }}
                >
                  {runtimeBindingConfigPreview(binding)}
                </pre>
              </div>
            ))}
          </div>
        </>
      ) : (
        <p className="state__hint">{t('integrationsCatalog.pluginDrawerBody.noBindings')}</p>
      )}
              </>
            ),
          },
          {
            id: 'activity',
            label: t('integrationsCatalog.pluginDrawerBody.tabs.activity'),
            panel:
              validationRuns.length || approvalEvents.length ? (
                <PluginAuditTrail validationRuns={validationRuns} approvalEvents={approvalEvents} />
              ) : (
                <p className="state__hint">{t('integrationsCatalog.pluginDrawerBody.noActivity')}</p>
              ),
          },
        ]}
      />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '14px' }}>
        <Button label={t('integrationsCatalog.pluginDrawerBody.openInIntakeMappings')} iconName="edit" kind="ghost" onClick={onOpenMapping} />
        <Button
          label={isExporting ? t('integrationsCatalog.pluginDrawerBody.exportingHandoff') : t('integrationsCatalog.pluginDrawerBody.exportHandoff')}
          iconName="download"
          kind="ghost"
          capability={CAP.INTEGRATION_PLUGINS_WRITE}
          disabled={!activeVersion || isExporting}
          onClick={() => void runExportHandoff()}
        />
        <div style={{ flex: 1 }} />
        <Button
          label={isRunningValidation ? t('integrationsCatalog.pluginDrawerBody.runningValidation') : t('integrationsCatalog.pluginDrawerBody.runValidation')}
          iconName="play"
          kind="primary"
          capability={CAP.INTEGRATION_PLUGINS_TEST}
          disabled={!latest || isRunningValidation}
          onClick={() => void runValidation()}
        />
        <Button
          label={t('integrationsCatalog.pluginDrawerBody.runTestEvent')}
          iconName="play"
          kind="ghost"
          capability={CAP.INTEGRATION_PLUGINS_TEST}
          onClick={onRunTest}
        />
      </div>
      {validationError ? (
        <div className="state__hint" role="status" style={{ color: 'var(--danger)', marginTop: '8px' }}>
          {fill(t('integrationsCatalog.pluginDrawerBody.validationFailed2'), { validationError: String(validationError) })}
        </div>
      ) : null}
      {exportError ? (
        <div className="state__hint" role="status" style={{ color: 'var(--danger)', marginTop: '8px' }}>
          {fill(t('integrationsCatalog.pluginDrawerBody.exportHandoffFailed2'), { exportError: String(exportError) })}
        </div>
      ) : null}
      {exportHandoff ? <PluginExportHandoffCard handoff={exportHandoff} /> : null}
    </div>
  );
}

export function CatalogModule() {
  const { t, tCount, fmtNumber } = useI18n();
  const navigate = useNavigate();
  const consoleNavigate = useConsoleNavigator();
  const drawer = useDrawer();
  const modal = useModal();
  const { user, scope, currentTenantId } = useIdentity();
  const canRead = useCapability(CAP.INTEGRATION_PLUGINS_READ);
  const installPlugin = useInstallIntegrationPlugin();
  const uninstallPlugin = useUninstallIntegrationPlugin();
  // Wave 9 W9-2 lifecycle transitions wired into the catalog drawer footer.
  const submitPlugin = useSubmitIntegrationPlugin();
  const approvePlugin = useApproveIntegrationPlugin();
  const activatePlugin = useActivateIntegrationPlugin();
  const deactivatePlugin = useDeactivateIntegrationPlugin();
  const readQueryOptions = useMemo(() => ({ enabled: canRead }), [canRead]);
  const pluginsQuery = useResourceList<IntegrationPlugin>(
    'integration_plugins',
    undefined,
    readQueryOptions,
  );
  // W27 — paired projection view `public.v_integration_plugin_directory`
  // (supabase/migrations/202604302540_v_integration_plugin_directory.sql).
  // Surfaces vendor (metadata.vendor) + version_label + version_count +
  // latest_version_no/status + active_version_status + binding/active counts
  // + has_active_version + is_pending_review. Production swap stays a single
  // `getSupabaseClient()` branch in
  // `data-source.ts:ui_list_resource_v1('integration_plugin_directory')`.
  const pluginDirectoryQuery =
    useResourceList<IntegrationPluginDirectoryRow>(
      'integration_plugin_directory',
      undefined,
      readQueryOptions,
    );
  const pluginDirectoryById = useMemo(() => {
    const map = new Map<string, IntegrationPluginDirectoryRow>();
    for (const r of pluginDirectoryQuery.data?.rows ?? []) {
      map.set(r.id, r);
    }
    return map;
  }, [pluginDirectoryQuery.data]);
  const plugins = pluginsQuery.data?.rows ?? [];
  const urlSource = useUrlSource();
  const focusParam = readUrlParam('focus', urlSource);
  const focusInRows = focusParam ? plugins.some((plugin) => plugin.id === focusParam) : false;
  const focusedPluginQuery = useResource<IntegrationPlugin>(
    'integration_plugins',
    canRead && focusParam && !focusInRows ? focusParam : undefined,
  );
  const focusedPlugin = focusParam
    ? plugins.find((plugin) => plugin.id === focusParam) ?? focusedPluginQuery.data ?? null
    : null;
  const displayedPlugins = useMemo(() => {
    if (!focusedPlugin) return plugins;
    return plugins.some((plugin) => plugin.id === focusedPlugin.id)
      ? plugins
      : [focusedPlugin, ...plugins];
  }, [focusedPlugin, plugins]);
  const openedFocusRef = useRef<string | null>(null);

  // Strict canonical option lists. Plugin kind, source type, and auth mode resolve through
  // `integration_plugin_kind` / `integration_plugin_source_type` / `integration_plugin_auth_mode`
  // lookup categories
  // (lib/seed-raw/lookups.js). Defaults derive from the first canonical row
  // flagged as default, falling back to lookup ordering authority via `rank`.
  const liveLookupEnabled = api.hasConsoleLiveBackend();
  const pluginKindLookupQuery = useQuery({
    queryKey: ['lookup', 'integration_plugin_kind', 'live'],
    queryFn: () => api.getLookupsLive('integration_plugin_kind'),
    enabled: liveLookupEnabled,
  });
  const sourceTypeLookupQuery = useQuery({
    queryKey: ['lookup', 'integration_plugin_source_type', 'live'],
    queryFn: () => api.getLookupsLive('integration_plugin_source_type'),
    enabled: liveLookupEnabled,
  });
  const authModeLookupQuery = useQuery({
    queryKey: ['lookup', 'integration_plugin_auth_mode', 'live'],
    queryFn: () => api.getLookupsLive('integration_plugin_auth_mode'),
    enabled: liveLookupEnabled,
  });
  const pluginKindOptions = useMemo(
    () => {
      const liveRows = normalizeLookupOptions((pluginKindLookupQuery.data ?? []) as LookupOption[]);
      if (liveRows.length > 0) return liveRows;
      return normalizeLookupOptions(api.getLookups('integration_plugin_kind') ?? []);
    },
    [pluginKindLookupQuery.data],
  );
  const sourceTypeOptions = useMemo(
    () => {
      const liveRows = normalizeLookupOptions((sourceTypeLookupQuery.data ?? []) as LookupOption[]);
      if (liveRows.length > 0) return liveRows;
      return normalizeLookupOptions(api.getLookups('integration_plugin_source_type') ?? []);
    },
    [sourceTypeLookupQuery.data],
  );
  const authModeOptions = useMemo(
    () => {
      const liveRows = normalizeLookupOptions((authModeLookupQuery.data ?? []) as LookupOption[]);
      if (liveRows.length > 0) return liveRows;
      return normalizeLookupOptions(api.getLookups('integration_plugin_auth_mode') ?? []);
    },
    [authModeLookupQuery.data],
  );
  const defaultPluginKind = defaultLookupValue(pluginKindOptions);
  const defaultSourceType = defaultLookupValue(sourceTypeOptions);
  const defaultAuthMode = defaultLookupValue(authModeOptions);
  const word = useCatalogWord();
  const [view, setView] = useState<CatalogView>(readCatalogView);
  const [filter, setFilter] = useState<'all' | 'attention'>('all');
  const [manualDraftReadback, setManualDraftReadback] = useState<ManualDraftReadback | null>(null);

  function resolvePluginLifecycleScope(): { scope_type: string; scope_id: string | null } {
    if (scope.resource?.id) return { scope_type: 'resource', scope_id: scope.resource.id };
    if (scope.source?.id) return { scope_type: 'source', scope_id: scope.source.id };
    if (scope.sender?.id) return { scope_type: 'sender', scope_id: scope.sender.id };
    if (scope.client?.id) return { scope_type: 'client', scope_id: scope.client.id };
    if (scope.tenant?.id) return { scope_type: 'tenant', scope_id: scope.tenant.id };
    return { scope_type: 'global', scope_id: null };
  }

  function openAddIntegration() {
    if (!defaultPluginKind || !defaultSourceType || !defaultAuthMode) {
      pushToast(t('integrationsCatalog.catalogModule.integrationLookupOptionsAre'), 'warn');
      return;
    }
    setManualDraftReadback(null);
    modal.open({
      title: t('integrationsCatalog.catalogModule.addIntegration'),
      body: (
        <ManualIntegrationDraftModal
          pluginKindOptions={pluginKindOptions}
          sourceTypeOptions={sourceTypeOptions}
          authModeOptions={authModeOptions}
          defaultPluginKind={defaultPluginKind}
          defaultSourceType={defaultSourceType}
          defaultAuthMode={defaultAuthMode}
          onCancel={() => modal.close()}
          onCreate={async (values) => {
            try {
              const outcome = await installPlugin.mutateAsync({
                plugin_name: values.pluginName,
                plugin_kind: values.pluginKind,
                source_type: values.sourceType,
                inbound_config: { auth_mode: values.authMode },
                vendor: values.vendor,
              });
              const initialReadback = manualDraftReadbackFromOutcome(outcome, values);
              const [pluginsResult, directoryResult] = await Promise.allSettled([
                pluginsQuery.refetch(),
                pluginDirectoryQuery.refetch(),
              ]);
              const refreshedPlugins =
                pluginsResult.status === 'fulfilled' ? (pluginsResult.value.data?.rows ?? []) : [];
              const refreshedDirectory =
                directoryResult.status === 'fulfilled' ? (directoryResult.value.data?.rows ?? []) : [];
              const pluginId = initialReadback.pluginId;
              const refreshedPlugin = pluginId
                ? refreshedPlugins.find((plugin) => plugin.id === pluginId) ?? null
                : null;
              const refreshedDirectoryRow = pluginId
                ? refreshedDirectory.find((row) => row.id === pluginId) ?? null
                : null;
              setManualDraftReadback({
                ...initialReadback,
                status: refreshedPlugin?.status ?? initialReadback.status,
                visibleInCatalog: Boolean(refreshedPlugin),
                visibleInDirectory: Boolean(refreshedDirectoryRow),
                directoryStatus:
                  refreshedDirectoryRow?.latest_version_status
                  ?? refreshedDirectoryRow?.active_version_status
                  ?? null,
              });
              pushToast(fill(t('integrationsCatalog.catalogModule.pluginDraftCreated'), { value: String(values.pluginName || values.vendor) }), 'good');
              return true;
            } catch (err) {
              pushToast(fill(t('integrationsCatalog.catalogModule.createFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
              return false;
            }
          }}
        />
      ),
    });
  }

  async function openPluginDrawer(p: IntegrationPlugin) {
    const [freshPluginResult, directoryResult, versionsResult] = await Promise.allSettled([
      api.ui_get_resource_v1<IntegrationPlugin>('integration_plugins', p.id),
      api.ui_get_resource_v1<IntegrationPluginDirectoryRow>('integration_plugin_directory', p.id),
      api.ui_list_resource_v1<IntegrationPluginVersion>('integration_plugin_versions'),
    ]);
    const freshPlugin =
      freshPluginResult.status === 'fulfilled' && freshPluginResult.value
        ? freshPluginResult.value
        : null;
    const directory =
      directoryResult.status === 'fulfilled' && directoryResult.value
        ? directoryResult.value
        : pluginDirectoryById.get(p.id) ?? null;
    const plugin: IntegrationPlugin = {
      ...p,
      ...(freshPlugin ?? {}),
      vendor: directory?.vendor ?? freshPlugin?.vendor ?? p.vendor,
      version: directory?.version_label ?? freshPlugin?.version ?? p.version,
      binding: freshPlugin?.binding ?? p.binding,
      status: freshPlugin?.status ?? p.status,
      active_version_id:
        freshPlugin && Object.prototype.hasOwnProperty.call(freshPlugin, 'active_version_id')
          ? freshPlugin.active_version_id
          : p.active_version_id,
    };

    const versions: IntegrationPluginVersion[] =
      versionsResult.status === 'fulfilled'
        ? sortPluginVersions((versionsResult.value.rows || []).filter((v) => v.plugin_id === plugin.id))
        : [];
    let validationRuns: IntegrationPluginValidationRun[] = [];
    let approvalEvents: IntegrationPluginApprovalEvent[] = [];
    let bindings: IntegrationPluginBinding[] = [];
    const versionIds = new Set(
      [
        ...versions.map((v) => v.id),
        typeof plugin.active_version_id === 'string' ? plugin.active_version_id : null,
      ].filter((id): id is string => Boolean(id)),
    );
    if (versionIds.size > 0) {
      const versionIdList = Array.from(versionIds);
      const listPluginVersionRows = async <T extends { id?: string | null },>(
        resource: string,
        sort: { key: string; dir?: 'asc' | 'desc' },
      ): Promise<T[]> => {
        const results = await Promise.allSettled(
          versionIdList.map((pluginVersionId) =>
            api.ui_list_resource_v1<T>(
              resource,
              {
                filter: { plugin_version_id: pluginVersionId },
                page_size: 50,
                sort,
              },
            ),
          ),
        );
        const rows = results.flatMap((result) =>
          result.status === 'fulfilled' ? (result.value.rows || []) : [],
        );
        const seen = new Set<string>();
        return rows.filter((row) => {
          const id = typeof row.id === 'string' ? row.id : '';
          if (!id) return true;
          if (seen.has(id)) return false;
          seen.add(id);
          return true;
        });
      };
      const [validationResult, approvalResult, bindingResult] = await Promise.allSettled([
        listPluginVersionRows<IntegrationPluginValidationRun>(
          'integration_plugin_validation_runs',
          { key: 'created_at', dir: 'desc' },
        ),
        listPluginVersionRows<IntegrationPluginApprovalEvent>(
          'integration_plugin_approval_events',
          { key: 'created_at', dir: 'desc' },
        ),
        listPluginVersionRows<IntegrationPluginBinding>(
          'integration_plugin_bindings',
          { key: 'updated_at', dir: 'desc' },
        ),
      ]);
      if (validationResult.status === 'fulfilled') {
        validationRuns = validationResult.value.filter((row) =>
          versionIds.has(row.plugin_version_id),
        );
      }
      if (approvalResult.status === 'fulfilled') {
        approvalEvents = approvalResult.value.filter((row) =>
          versionIds.has(row.plugin_version_id),
        );
      }
      if (bindingResult.status === 'fulfilled') {
        bindings = bindingResult.value.filter((row) =>
          versionIds.has(row.plugin_version_id),
        );
      }
    }
    const rollbackTarget = resolveRollbackTargetVersion(plugin, versions, bindings);
    const rollbackTargetLabel = pluginVersionDisplay(rollbackTarget);
    const rollbackDisabledReason = !plugin.active_version_id
      ? t('integrationsCatalog.catalogModule.rollbackNeedsActiveVersion')
      : !rollbackTarget
        ? t('integrationsCatalog.catalogModule.rollbackNeedsReusableBinding')
        : null;
    drawer.open({
      title: plugin.name,
      size: 'lg',
      body: (
        <PluginDrawerBody
          plugin={plugin}
          versions={versions}
          validationRuns={validationRuns}
          approvalEvents={approvalEvents}
          bindings={bindings}
          lifecycleScope={resolvePluginLifecycleScope()}
          onOpenMapping={() => {
            drawer.close();
            navigate({ to: '/integrations/mapping' });
          }}
          onRunValidation={async (latest) => {
            await api.runPluginTest(
              plugin.id,
              {
                event: { type: 'shipment.created' },
                metadata: { source: 'console_v2_catalog_validation' },
              },
              latest.id,
            );
            pushToast(fill(t('integrationsCatalog.catalogModule.validationRunRecorded'), { name: String(plugin.name), value: String(pluginVersionDisplay(latest)) }), 'good');
            await openPluginDrawer(plugin);
          }}
          onRunTest={() => {
            drawer.close();
            const apiRouteBinding = bindings.find((binding) =>
              isApiRouteRuntimeBinding(binding)
              && typeof binding.runtime_resource_id === 'string'
              && binding.runtime_resource_id.trim(),
            );
            if (apiRouteBinding) {
              const apiSourceBinding = runtimeSourceTokenBindingForApiRoute(bindings, apiRouteBinding);
              const issuedToken = runtimeBindingPayloadText(apiSourceBinding, 'issued_token');
              if (issuedToken) {
                const sourceName = runtimeBindingPayloadText(apiSourceBinding, 'source_identifier') || plugin.name;
                const stashed = stashExternalIntakeSourceToken('api-gateway', {
                  token: issuedToken,
                  source_id: apiSourceBinding?.runtime_resource_id
                    ? String(apiSourceBinding.runtime_resource_id)
                    : null,
                  source_name: sourceName,
                  user_id: user.id,
                  organization_id: currentTenantId(),
                });
                if (!stashed) {
                  pushToast(t('integrationsCatalog.catalogModule.tokenHandoffIsUnavailable'), 'warn');
                }
              }
              const search = new URLSearchParams({
                view: 'routes',
                focusRoute: String(apiRouteBinding.runtime_resource_id),
              });
              const packId = runtimeBindingPayloadText(apiRouteBinding, 'pack_id');
              if (packId) search.set('routePackId', packId);
              consoleNavigate(`/insights/api-gateway?${search.toString()}`);
              return;
            }
            const webhookSourceBinding = bindings.find((binding) =>
              isWebhookSourceRuntimeBinding(binding)
              && binding.enabled !== false
              && typeof binding.runtime_resource_id === 'string'
              && binding.runtime_resource_id.trim(),
            );
            const search = new URLSearchParams({ plugin_id: plugin.id });
            if (webhookSourceBinding?.runtime_resource_id) {
              search.set('source_id', String(webhookSourceBinding.runtime_resource_id));
            }
            const issuedToken = runtimeBindingPayloadText(webhookSourceBinding, 'issued_token');
            if (issuedToken) {
              const sourceName = runtimeBindingPayloadText(webhookSourceBinding, 'source_identifier') || plugin.name;
              const stashed = stashExternalIntakeSourceToken('webhook-tester', {
                token: issuedToken,
                source_id: webhookSourceBinding?.runtime_resource_id
                  ? String(webhookSourceBinding.runtime_resource_id)
                  : null,
                source_name: sourceName,
                user_id: user.id,
                organization_id: currentTenantId(),
              });
              if (!stashed) {
                pushToast(t('integrationsCatalog.catalogModule.tokenHandoffIsUnavailable'), 'warn');
              }
            }
            consoleNavigate(`/integrations/webhook-tester?${search.toString()}`);
          }}
          onAfterBindingToggle={() => openPluginDrawer(plugin)}
        />
      ),
      footer: (
        <div style={{ display: 'flex', gap: '8px', width: '100%', flexWrap: 'wrap' }}>
          {/* Cycle E P1 #5 + P1 #6 closure (AGENTS.md §2 ZERO HARDCODING +
              §4 SSOT): lifecycle CTAs project from canonical
              `plugin_status.metadata.next_actions` (see lookups.js). The
              status->action transitions live on the canonical lookup row,
              not in an inline `switch (latest.status)` ladder. The
              `scope_type` for activate/set-binding derives from the
              caller's resolved identity scope chain (lowest non-empty
              ladder rung wins) — no inline `'tenant'` literal. Both
              capability gates remain in place; inner RPCs assert the
              granular `.approve` / `.activate` capability per row. */}
          {(() => {
            const latest = versions[0];
            if (!latest) return null;
            const activeVersion = plugin.active_version_id
              ? versions.find((version) => version.id === plugin.active_version_id) ?? null
              : null;
            // SSOT — canonical next_actions for this version's status.
            const statusRow = lookupRow('plugin_status', latest.status) as
              | { metadata?: { next_actions?: string[] } }
              | null;
            const nextActions: string[] = statusRow?.metadata?.next_actions ?? [];
            const activeStatusRow = activeVersion
              ? lookupRow('plugin_status', activeVersion.status) as
                | { metadata?: { next_actions?: string[] } }
                | null
              : null;
            const activeNextActions: string[] = activeStatusRow?.metadata?.next_actions ?? [];
            // Scope type derives from the resolved scope chain (lowest
            // non-empty ladder rung wins). Falls back to 'global' only if
            // the operator has no scope selected, which is a safe default
            // for activation/binding (the inner RPC re-validates).
            const lifecycleScope = resolvePluginLifecycleScope();

            const buttons: Array<ReactNode> = [];
            if (nextActions.includes('submit')) {
              buttons.push(
                <Button
                  key="submit"
                  label={t('integrationsCatalog.catalogModule.submitForReview')}
                  iconName="upload"
                  kind="primary"
                  capability={CAP.INTEGRATION_PLUGINS_WRITE}
                  onClick={async () => {
                    try {
                      await submitPlugin.mutateAsync({ plugin_version_id: latest.id });
                      pushToast(fill(t('integrationsCatalog.catalogModule.submittedV'), { name: String(plugin.name), version: pluginVersionDisplay(latest) }), 'good');
                      await openPluginDrawer(plugin);
                    } catch (err) {
                      pushToast(fill(t('integrationsCatalog.catalogModule.submitFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
                    }
                  }}
                />,
              );
            }
            if (nextActions.includes('approve')) {
              buttons.push(
                <Button
                  key="approve"
                  label={t('integrationsCatalog.catalogModule.approve')}
                  iconName="check"
                  kind="primary"
                  capability={CAP.INTEGRATION_PLUGINS_APPROVE}
                  onClick={async () => {
                    try {
                      await approvePlugin.mutateAsync({
                        plugin_version_id: latest.id,
                        decision: 'approved',
                      });
                      pushToast(fill(t('integrationsCatalog.catalogModule.approvedV'), { name: String(plugin.name), version: pluginVersionDisplay(latest) }), 'good');
                      await openPluginDrawer(plugin);
                    } catch (err) {
                      pushToast(fill(t('integrationsCatalog.catalogModule.approveFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
                    }
                  }}
                />,
              );
            }
            if (nextActions.includes('reject')) {
              buttons.push(
                <Button
                  key="reject"
                  label={t('integrationsCatalog.catalogModule.reject')}
                  iconName="x"
                  kind="ghost"
                  capability={CAP.INTEGRATION_PLUGINS_APPROVE}
                  onClick={async () => {
                    try {
                      await approvePlugin.mutateAsync({
                        plugin_version_id: latest.id,
                        decision: 'rejected',
                      });
                      pushToast(fill(t('integrationsCatalog.catalogModule.rejectedV'), { name: String(plugin.name), version: pluginVersionDisplay(latest) }), 'warn');
                      await openPluginDrawer(plugin);
                    } catch (err) {
                      pushToast(fill(t('integrationsCatalog.catalogModule.rejectFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
                    }
                  }}
                />,
              );
            }
            if (nextActions.includes('activate')) {
              buttons.push(
                <Button
                  key="activate"
                  label={t('integrationsCatalog.catalogModule.activate')}
                  iconName="bolt"
                  kind="primary"
                  capability={CAP.INTEGRATION_PLUGINS_ACTIVATE}
                  onClick={async () => {
                    try {
                      await activatePlugin.mutateAsync({
                        plugin_version_id: latest.id,
                        scope_type: lifecycleScope.scope_type,
                        scope_id: lifecycleScope.scope_id,
                      });
                      pushToast(fill(t('integrationsCatalog.catalogModule.activatedV'), { name: String(plugin.name), version: pluginVersionDisplay(latest) }), 'good');
                      await openPluginDrawer(plugin);
                    } catch (err) {
                      pushToast(fill(t('integrationsCatalog.catalogModule.activateFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
                    }
                  }}
                />,
              );
            }
            if (activeVersion && activeNextActions.includes('deactivate')) {
              buttons.push(
                <Button
                  key="deactivate"
                  label={t('integrationsCatalog.catalogModule.deactivatePlugin')}
                  iconName="pause"
                  kind="danger"
                  capability={CAP.INTEGRATION_PLUGINS_ACTIVATE}
                  disabled={!plugin.active_version_id}
                  onClick={async () => {
                    try {
                      await deactivatePlugin.mutateAsync({
                        plugin_id: plugin.id,
                        plugin_version_id: activeVersion.id,
                        reason: `Console deactivate ${plugin.name} ${pluginVersionDisplay(activeVersion)}`,
                      });
                      pushToast(fill(t('integrationsCatalog.catalogModule.deactivated'), { name: String(plugin.name), value: String(pluginVersionDisplay(activeVersion)) }), 'warn');
                      await openPluginDrawer(plugin);
                    } catch (err) {
                      pushToast(fill(t('integrationsCatalog.catalogModule.deactivateFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
                    }
                  }}
                />,
              );
            }
            return buttons.length > 0 ? <>{buttons}</> : null;
          })()}
          <div style={{ flex: 1 }} />
          {rollbackDisabledReason ? (
            <span className="state__hint" role="status" style={{ margin: 0 }}>
              {rollbackDisabledReason}
            </span>
          ) : null}
          <Button
            label={rollbackTarget ? fill(t('integrationsCatalog.catalogModule.rollbackTo'), { rollbackTargetLabel: String(rollbackTargetLabel) }) : t('integrationsCatalog.catalogModule.rollbackUnavailable')}
            iconName="history"
            kind="danger"
            capability={CAP.INTEGRATION_PLUGINS_ACTIVATE}
            disabled={!rollbackTarget}
            title={rollbackDisabledReason ?? fill(t('integrationsCatalog.catalogModule.rollbackTo2'), { name: String(plugin.name), rollbackTargetLabel: String(rollbackTargetLabel) })}
            onClick={async () => {
              if (!rollbackTarget) return;
              try {
                await uninstallPlugin.mutateAsync({
                  plugin_id: plugin.id,
                  target_plugin_version_id: rollbackTarget.id,
                  reason: `Console rollback to ${rollbackTargetLabel}`,
                });
                pushToast(fill(t('integrationsCatalog.catalogModule.rollbackApplied'), { name: String(plugin.name), rollbackTargetLabel: String(rollbackTargetLabel) }), 'warn');
                await openPluginDrawer(plugin);
              } catch (err) {
                pushToast(fill(t('integrationsCatalog.catalogModule.rollbackFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
              }
            }}
          />
        </div>
      ),
    });
  }

  useEffect(() => {
    if (!focusParam) {
      openedFocusRef.current = null;
      return undefined;
    }
    if (openedFocusRef.current === focusParam) return undefined;
    if (!focusedPlugin) return undefined;
    const frame = window.requestAnimationFrame(() => {
      void openPluginDrawer(focusedPlugin);
      openedFocusRef.current = focusParam;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusParam, focusedPlugin]);

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="int-catalog"
          eyebrow={t('integrationsCatalog.catalogModule.integrations')}
          titleAccent={t('integrationsCatalog.catalogModule.titleAccent')}
          titlePlain={t('integrationsCatalog.catalogModule.titlePlain')}
          pills={[]}
        />
        <StateView
          kind="denied"
          capability={CAP.INTEGRATION_PLUGINS_READ}
          hint={t('integrationsCatalog.catalogModule.youDoNotHave')}
        />
      </div>
    );
  }

  if (pluginsQuery.isLoading) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="int-catalog"
          eyebrow={t('integrationsCatalog.catalogModule.integrations')}
          titleAccent={t('integrationsCatalog.catalogModule.titleAccent')}
          titlePlain={t('integrationsCatalog.catalogModule.titlePlain')}
          pills={[]}
        />
        <StateView kind="loading" />
      </div>
    );
  }

  if (pluginsQuery.error) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="int-catalog"
          eyebrow={t('integrationsCatalog.catalogModule.integrations')}
          titleAccent={t('integrationsCatalog.catalogModule.titleAccent')}
          titlePlain={t('integrationsCatalog.catalogModule.titlePlain')}
          pills={[]}
        />
        <StateView kind="error" onRetry={() => void pluginsQuery.refetch()} />
      </div>
    );
  }

  const items: CatalogItem[] = displayedPlugins
    .map((plugin) => {
      const directory = pluginDirectoryById.get(plugin.id);
      const bindingCount = directory?.binding_count ?? 0;
      const activeBindingCount = directory?.active_binding_count ?? 0;
      return {
        id: plugin.id,
        name: plugin.name,
        vendor: directory?.vendor ?? plugin.vendor ?? null,
        kind: pluginKindLabel(plugin.plugin_kind, word),
        version: directory?.version_label ?? plugin.version ?? null,
        usedFor: normalizePluginBindingLabel(plugin.binding),
        bindingLabel: formatPluginBindingLabel(plugin.binding, activeBindingCount, bindingCount, tCount, fmtNumber),
        versionCount: directory?.version_count ?? 0,
        bindingCount,
        activeBindingCount,
        health: plugin.health ?? null,
        status: plugin.status,
        pendingReview: directory?.is_pending_review ?? false,
      };
    })
    .sort(byHealth);
  const attention = items.filter((item) => {
    const tone = lookupRow('plugin_status', item.status)?.tone;
    return item.pendingReview || tone === 'warn' || tone === 'danger';
  });
  const shown = filter === 'attention' ? attention : items;
  const openById = (id: string) => {
    const plugin = displayedPlugins.find((candidate) => candidate.id === id);
    if (plugin) void openPluginDrawer(plugin);
  };
  const chooseView = (next: CatalogView) => {
    setView(next);
    saveCatalogView(next);
  };

  return (
    <div className="page">
      <PageHeader
        moduleKey="int-catalog"
        eyebrow={t('integrationsCatalog.catalogModule.integrations')}
        titleAccent={t('integrationsCatalog.catalogModule.titleAccent')}
        titlePlain={t('integrationsCatalog.catalogModule.titlePlain')}
        pills={[
          <ScopePill key="scope" scopeType="tenant" scopeId={scope.tenant?.id} />,
          <span key="src" className="chip chip--xs mono">{t('integrationsCatalog.catalogModule.pluginLifecycleVersions')}</span>,
          <span key="dir" className="chip chip--xs mono">{t('integrationsCatalog.catalogModule.catalogDirectory')}</span>,
        ]}
        actions={[
          <span
            key="view"
            role="group"
            aria-label={t('integrationsCatalog.list.viewAs')}
            style={{ display: 'inline-flex', gap: 4 }}
          >
            {(['list', 'cards'] as const).map((option) => (
              <button
                key={option}
                type="button"
                className={`btn ${view === option ? '' : 'btn--ghost'}`}
                aria-pressed={view === option}
                onClick={() => chooseView(option)}
              >
                {t(`integrationsCatalog.list.${option}`)}
              </button>
            ))}
          </span>,
          <Button
            key="add"
            label={t('integrationsCatalog.catalogModule.addIntegration')}
            iconName="plus"
            kind="primary"
            capability={CAP.INTEGRATION_PLUGINS_WRITE}
            disabled={!defaultPluginKind || !defaultSourceType || !defaultAuthMode}
            onClick={openAddIntegration}
          />,
        ]}
      />
      {manualDraftReadback ? (
        <section
          className="card"
          data-testid="integration-catalog-manual-draft-readback"
          style={{ margin: '0 16px 12px', display: 'grid', gap: '8px' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <Chip
              label={
                manualDraftReadback.visibleInCatalog && manualDraftReadback.visibleInDirectory
                  ? t('integrationsCatalog.catalogModule.integrationConfirmed')
                  : t('integrationsCatalog.catalogModule.finishingIntegrationConfirmation')
              }
              kind={
                manualDraftReadback.visibleInCatalog && manualDraftReadback.visibleInDirectory
                  ? 'good'
                  : 'warn'
              }
            />
            <Chip
              label={manualDraftReadback.visibleInCatalog ? t('integrationsCatalog.catalogModule.catalogAvailable') : t('integrationsCatalog.catalogModule.catalogUpdating')}
              kind={manualDraftReadback.visibleInCatalog ? 'good' : 'warn'}
              size="xs"
            />
            <Chip
              label={manualDraftReadback.visibleInDirectory ? t('integrationsCatalog.catalogModule.directoryAvailable') : t('integrationsCatalog.catalogModule.directoryUpdating')}
              kind={manualDraftReadback.visibleInDirectory ? 'good' : 'warn'}
              size="xs"
            />
            <span style={{ fontWeight: 600 }}>{manualDraftReadback.name || manualDraftReadback.vendor}</span>
            {manualDraftReadback.status ? <PluginStatusChip value={manualDraftReadback.status} /> : null}
          </div>
          <div className="state__hint" style={{ color: 'var(--ink-3)', fontSize: '12px' }}>
            {[
              t('integrationsCatalog.draftReadback.confirmed'),
              manualDraftReadback.vendor ? fill(t('integrationsCatalog.draftReadback.vendor'), { value: manualDraftReadback.vendor }) : null,
              manualDraftReadback.pluginKind
                ? fill(t('integrationsCatalog.draftReadback.type'), { value: pluginKindLabel(manualDraftReadback.pluginKind, word) })
                : null,
              manualDraftReadback.sourceType
                ? fill(t('integrationsCatalog.draftReadback.source'), { value: word(manualDraftReadback.sourceType, lookupLabel(sourceTypeOptions, manualDraftReadback.sourceType)) })
                : null,
              manualDraftReadback.authMode
                ? fill(t('integrationsCatalog.draftReadback.security'), { value: word(manualDraftReadback.authMode, lookupLabel(authModeOptions, manualDraftReadback.authMode)) })
                : null,
              manualDraftReadback.directoryStatus
                ? fill(t('integrationsCatalog.draftReadback.directory'), {
                    value: word(
                      manualDraftReadback.directoryStatus,
                      lookupRow('plugin_status', manualDraftReadback.directoryStatus)?.label
                      ?? humanizeToken(manualDraftReadback.directoryStatus),
                    ),
                  })
                : null,
              manualDraftReadback.pluginId ? fill(t('integrationsCatalog.draftReadback.reference'), { value: manualDraftReadback.pluginId }) : null,
              manualDraftReadback.visibleInCatalog ? t('integrationsCatalog.draftReadback.catalogConfirmed') : null,
              manualDraftReadback.visibleInDirectory ? t('integrationsCatalog.draftReadback.directoryConfirmed') : null,
            ].filter(Boolean).join(' | ')}
          </div>
        </section>
      ) : null}
      {displayedPlugins.length === 0 ? (
        <StateView
          kind="empty"
          title={t('integrationsCatalog.catalogModule.noPluginsRegistered')}
          hint={t('integrationsCatalog.catalogModule.addAnIntegrationTo')}
        />
      ) : (
        <>
          <CountTabs
            label={t('integrationsCatalog.list.show')}
            value={filter}
            onChange={setFilter}
            tabs={[
              { id: 'all', label: t('integrationsCatalog.list.all'), count: items.length },
              { id: 'attention', label: t('integrationsCatalog.list.needsAttention'), count: attention.length },
            ]}
          />
          {shown.length === 0 ? (
            <StateView kind="empty" title={t('integrationsCatalog.list.nothingNeedsAttention')} hint="" />
          ) : view === 'cards' ? (
            <PluginCatalogCards items={shown} focusedId={focusParam ?? null} onOpen={openById} />
          ) : (
            <PluginCatalogList items={shown} focusedId={focusParam ?? null} onOpen={openById} />
          )}
        </>
      )}
      {drawer.node}
      {modal.node}
    </div>
  );
}
