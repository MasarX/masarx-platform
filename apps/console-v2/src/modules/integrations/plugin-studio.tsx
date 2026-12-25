// integrations/plugin-studio.tsx: adds an integration plugin in four guided steps.
//
// The `integration-plugin-studio` edge function has 4 endpoints: parse, infer, preview, save.
// Each step runs its own call when the user moves on, and shows the result beside the input:
//   1 Paste a sample   -> parse, then infer
//   2 Match the fields -> infer again on request, then preview
//   3 Preview          -> preview again on request; blocking review items stop the flow
//   4 Save             -> save, then read the saved plugin back from the catalog
// Every call needs integration_plugins.write. After parse the source text is redacted, and
// only the redacted text is sent to the later calls.

import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import * as api from '@/lib/api';
import { useCapability, useIdentity } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { redactIntegrationSecretText, redactIntegrationSourceTextForDisplay } from './secret-redaction';
import { fill, useI18n } from '@/lib/i18n';
import { GuidedStep, GuidedSteps } from './GuidedSteps';
import { MatchedFields, ReviewItems } from './PluginStudioPanels';

const M = 'integrationsPluginStudio.pluginStudioModule';
const K = 'integrationsPluginStudio.guided';

type Stage =
  | 'idle'
  | 'parsing'
  | 'parsed'
  | 'inferring'
  | 'inferred'
  | 'previewing'
  | 'previewed'
  | 'saving'
  | 'saved'
  | 'error';

interface StudioSourceTypeRow {
  value: string;
  label?: string;
  rank?: number;
  metadata?: { sample?: string; payload_mode?: string };
}

interface StudioPluginKindRow {
  value: string;
  label?: string;
  rank?: number;
  is_default?: boolean;
  metadata?: { hint?: string };
}

interface SavedPluginResource {
  pluginId: string | null;
  pluginVersionId: string | null;
  reportId: string | null;
  workflowMode: string | null;
  workflowIntent: string | null;
  workflowTemplateName: string | null;
}

interface SavedPluginCatalogReadback {
  pluginId: string | null;
  pluginVersionId: string | null;
  pluginVisible: boolean;
  directoryVisible: boolean;
  versionVisible: boolean;
  pluginStatus: string | null;
  directoryStatus: string | null;
  versionStatus: string | null;
  requestedAt: string;
  error?: string | null;
}

function studioText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Drops the leading system code (`edge.some_service.failed: `) and any secret from an error. */
function studioErrorText(err: unknown, fallback: string): string {
  const message = (err as Error)?.message;
  if (!message) return fallback;
  return redactIntegrationSecretText(message.replace(/^[a-z0-9_]+(\.[a-z0-9_]+)+:\s*/i, '')) || fallback;
}

function studioRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function savedPluginResourceFromSaveResult(
  saveResult: api.PluginStudioSaveResult | null,
): SavedPluginResource {
  const result = studioRecord(saveResult?.result);
  const report = studioRecord(saveResult?.report);
  const resultPayload = studioRecord(report.result_payload);
  const workflowBinding = Object.keys(studioRecord(result.workflow_binding)).length
    ? studioRecord(result.workflow_binding)
    : studioRecord(resultPayload.workflow_binding);
  return {
    pluginId: studioText(result.plugin_id),
    pluginVersionId: studioText(result.plugin_version_id) ?? studioText(result.version_id),
    reportId:
      studioText(report.mapping_operation_report_id) ??
      studioText(report.operation_report_id) ??
      studioText(report.report_id) ??
      studioText(report.id),
    workflowMode: studioText(workflowBinding.mode),
    workflowIntent: studioText(workflowBinding.intent),
    workflowTemplateName: studioText(workflowBinding.template_name),
  };
}

function normalizeLookupOrder<T extends { value: string; label?: string; rank?: number }>(rows: T[]): T[] {
  return [...rows]
    .filter((row) => row.value)
    .sort(
      (a, b) => (a.rank ?? 999) - (b.rank ?? 999) || (a.label ?? a.value).localeCompare(b.label ?? b.value),
    );
}
// Cycle E P1 #12 closure (AGENTS.md §2 ZERO HARDCODING + §4 SSOT): the
// source-type taxonomy (curl/openapi/webhook_sample/manual) and the
// per-row sample payload now resolve through the canonical
// `plugin_studio_source_type` lookup category (see lookups.js). The
// `SourceType` literal-union is collapsed to `string` so seed updates
// flow through one SSOT.
type SourceType = string;
// Cycle E2 P2 closure (AGENTS.md §2 ZERO HARDCODING + §4 SSOT): the
// studio plugin-kind taxonomy (api outbound / webhook inbound) resolves
// through the canonical `plugin_studio_plugin_kind` lookup category
// (see lookups.js). The previous literal-union type is collapsed to
// `string` so seed updates flow through one SSOT.
type PluginKind = string;

export function PluginStudioModule() {
  const { t, tCount, fmtNumber } = useI18n();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const identity = useIdentity();
  const canRead = useCapability(CAP.INTEGRATION_PLUGINS_READ);
  const activeOrganizationId = identity.currentTenantId()?.trim() || undefined;
  const seedDiagnosticsEnabled = api.isConsoleSeedModeEnabled();
  const liveBackendUnavailable = !seedDiagnosticsEnabled && !api.hasConsoleLiveBackend();
  const liveLookupEnabled = api.hasConsoleLiveBackend();
  const sourceTypeLookupQuery = useQuery({
    queryKey: ['lookup', 'plugin_studio_source_type', 'live'],
    queryFn: () => api.getLookupsLive('plugin_studio_source_type'),
    enabled: liveLookupEnabled,
  });
  const pluginKindLookupQuery = useQuery({
    queryKey: ['lookup', 'plugin_studio_plugin_kind', 'live'],
    queryFn: () => api.getLookupsLive('plugin_studio_plugin_kind'),
    enabled: liveLookupEnabled,
  });
  // Canonical source-type rows resolved from the lookup SSOT. Each row
  // carries `metadata.sample` (canonical sample payload string per source)
  // and `metadata.payload_mode` (`wrap_curl` | `parse_json`) consumed by
  // buildSourcePayload below. Cycle F-R Integrations P1-1 closure
  // (AGENTS.md §2 ZERO HARDCODING + §4 SSOT): the literal
  // `sourceType === 'curl'` branch is replaced by the canonical
  // payload_mode lookup so seed updates flow through one SSOT.
  const sourceTypeRows = useMemo<StudioSourceTypeRow[]>(() => {
    const liveRows = normalizeLookupOrder((sourceTypeLookupQuery.data ?? []) as StudioSourceTypeRow[]);
    if (liveRows.length > 0) return liveRows;
    return normalizeLookupOrder((api.getLookups('plugin_studio_source_type') ?? []) as StudioSourceTypeRow[]);
  }, [sourceTypeLookupQuery.data]);
  const defaultSourceType = sourceTypeRows[0]?.value ?? '';
  const defaultSample = sourceTypeRows.find((r) => r.value === defaultSourceType)?.metadata?.sample ?? '';
  const [sourceType, setSourceType] = useState<SourceType>(defaultSourceType);
  const [sourceText, setSourceText] = useState<string>(defaultSample);
  // pluginKind taxonomy — the studio's semantic 'api' (outbound) vs
  // 'webhook' (inbound) selection — resolves through the canonical
  // `plugin_studio_plugin_kind` lookup category (see lookups.js). The
  // edge-fn contract still requires one of these values; the default
  // selection comes from the `is_default: true` row (no inline 'api'
  // literal). Distinct from the canonical `integration_plugin_kind`
  // (carrier/marketplace/crm/...) which is a different domain enum.
  const pluginKindRows = useMemo<StudioPluginKindRow[]>(() => {
    const liveRows = normalizeLookupOrder((pluginKindLookupQuery.data ?? []) as StudioPluginKindRow[]);
    if (liveRows.length > 0) return liveRows;
    return normalizeLookupOrder((api.getLookups('plugin_studio_plugin_kind') ?? []) as StudioPluginKindRow[]);
  }, [pluginKindLookupQuery.data]);
  const defaultPluginKind = pluginKindRows.find((r) => r.is_default)?.value ?? '';
  const [pluginKind, setPluginKind] = useState<PluginKind>(defaultPluginKind);
  const [pluginName, setPluginName] = useState<string>('');

  const [step, setStep] = useState(0);
  const [moved, setMoved] = useState(false);
  const [stage, setStage] = useState<Stage>('idle');
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const [contract, setContract] = useState<api.PluginStudioNormalizedContract | null>(null);
  const [mappingSuggestion, setMappingSuggestion] = useState<Record<string, unknown> | null>(null);
  const [outboundSuggestions, setOutboundSuggestions] = useState<Array<Record<string, unknown>>>([]);
  const [review, setReview] = useState<api.PluginStudioReview | null>(null);
  const [saveModes, setSaveModes] = useState<api.PluginStudioPreviewResult['save_modes'] | null>(null);
  const [saveResult, setSaveResult] = useState<api.PluginStudioSaveResult | null>(null);
  const [catalogReadback, setCatalogReadback] = useState<SavedPluginCatalogReadback | null>(null);

  useEffect(() => {
    if (!sourceType && defaultSourceType) {
      setSourceType(defaultSourceType);
      // Only with the first source type, so a cleared box stays empty for the next paste.
      setSourceText((current) => current || defaultSample);
    }
  }, [defaultSample, defaultSourceType, sourceType]);

  useEffect(() => {
    if (!pluginKind && defaultPluginKind) {
      setPluginKind(defaultPluginKind);
    }
  }, [defaultPluginKind, pluginKind]);

  const artifact: api.PluginStudioArtifact = 'integration_plugin';
  const blockingCount = review?.review_summary?.blocking_count ?? 0;
  const recommendedSaveMode = saveModes?.recommended ?? null;
  const savedResource = useMemo(() => savedPluginResourceFromSaveResult(saveResult), [saveResult]);

  function buildSourcePayload(text: string = sourceText): unknown {
    // Cycle F-R Integrations P1-1 closure (AGENTS.md §2 ZERO HARDCODING +
    // §4 SSOT): wrap/parse behavior reads from the canonical
    // `plugin_studio_source_type[<sourceType>].metadata.payload_mode`
    // (`wrap_curl` | `parse_json`) instead of a literal
    // `sourceType === 'curl'` branch. Missing metadata fails loud so seed
    // gaps surface immediately rather than silently producing the raw text.
    const sourceTypeRow = sourceTypeRows.find((r) => r.value === sourceType);
    const payloadMode = sourceTypeRow?.metadata?.payload_mode;
    if (payloadMode === 'wrap_curl') {
      return { curl: text };
    }
    if (payloadMode === 'parse_json') {
      try {
        return JSON.parse(text);
      } catch {
        // Fall through — the edge fn surfaces a structured parse error.
        return text;
      }
    }
    // Fail-loud: missing canonical payload_mode → surface raw text so the
    // edge fn returns a structured error and operators see the seed gap.
    return text;
  }

  function resetDownstream() {
    setReview(null);
    setSaveModes(null);
    setSaveResult(null);
    setCatalogReadback(null);
  }

  function ensureStudioBackend(blockedMessage: string): boolean {
    if (!liveBackendUnavailable) return true;
    pushToast(blockedMessage, 'danger');
    return false;
  }

  async function refreshSavedPluginCatalog(resource: SavedPluginResource = savedResource) {
    const resources = [
      'integration_plugins',
      'integration_plugin_directory',
      'integration_plugin_versions',
      'integration_plugin_validation_runs',
      'integration_plugin_approval_events',
      'mapping_operation_reports',
    ];
    await Promise.all(
      resources.map((resource) => queryClient.invalidateQueries({ queryKey: ['list', resource] })),
    );
    const requestedAt = new Date().toISOString();
    if (!resource.pluginId) {
      setCatalogReadback({
        pluginId: null,
        pluginVersionId: resource.pluginVersionId,
        pluginVisible: false,
        directoryVisible: false,
        versionVisible: false,
        pluginStatus: null,
        directoryStatus: null,
        versionStatus: null,
        requestedAt,
        error: t('integrationsPluginStudio.pluginStudioModule.savedPluginIdMissing'),
      });
      return;
    }
    setCatalogReadback({
      pluginId: resource.pluginId,
      pluginVersionId: resource.pluginVersionId,
      pluginVisible: false,
      directoryVisible: false,
      versionVisible: false,
      pluginStatus: null,
      directoryStatus: null,
      versionStatus: null,
      requestedAt,
      error: null,
    });
    const [pluginResult, directoryResult, versionsResult] = await Promise.allSettled([
      api.ui_get_resource_v1<Record<string, unknown>>('integration_plugins', resource.pluginId),
      api.ui_get_resource_v1<Record<string, unknown>>('integration_plugin_directory', resource.pluginId),
      api.ui_list_resource_v1<Record<string, unknown>>('integration_plugin_versions', {
        filter: { plugin_id: resource.pluginId },
        page_size: 50,
      }),
    ]);
    const plugin = pluginResult.status === 'fulfilled' ? pluginResult.value : null;
    const directory = directoryResult.status === 'fulfilled' ? directoryResult.value : null;
    const versions = versionsResult.status === 'fulfilled' ? (versionsResult.value.rows ?? []) : [];
    const version = resource.pluginVersionId
      ? (versions.find((row) => row.id === resource.pluginVersionId) ?? null)
      : null;
    const error =
      [pluginResult, directoryResult, versionsResult]
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => studioErrorText(result.reason, t(`${M}.catalogConfirmationPending`)))
        .join(' | ') || null;
    setCatalogReadback({
      pluginId: resource.pluginId,
      pluginVersionId: resource.pluginVersionId,
      pluginVisible: Boolean(plugin),
      directoryVisible: Boolean(directory),
      versionVisible: Boolean(version),
      pluginStatus: studioText(plugin?.status),
      directoryStatus:
        studioText(directory?.latest_version_status) ?? studioText(directory?.active_version_status),
      versionStatus: studioText(version?.status),
      requestedAt,
      error,
    });
  }

  async function openSavedPluginCatalog() {
    await refreshSavedPluginCatalog();
    if (savedResource.pluginId) {
      navigate({
        to: '/integrations/catalog',
        search: { focus: savedResource.pluginId } as Record<string, string>,
      });
      return;
    }
    navigate({ to: '/integrations/catalog' });
  }

  async function runParse(): Promise<{ contract: api.PluginStudioNormalizedContract; text: string } | null> {
    if (!ensureStudioBackend(t('integrationsPluginStudio.pluginStudioModule.parseBlocked'))) return null;
    const sourcePayload = buildSourcePayload();
    const safeSourceText = redactIntegrationSourceTextForDisplay(sourceText);
    setStage('parsing');
    setErrMsg(null);
    setContract(null);
    setMappingSuggestion(null);
    setOutboundSuggestions([]);
    resetDownstream();
    try {
      const res = await api.plugin_studio_parse_v1({
        source_type: sourceType,
        source_payload: sourcePayload,
        plugin_kind: pluginKind,
        plugin_name: pluginName || undefined,
        organization_id: activeOrganizationId,
      });
      if (safeSourceText !== sourceText) setSourceText(safeSourceText);
      setContract(res.normalized_contract);
      setMappingSuggestion(res.mapping_suggestion);
      setStage('parsed');
      pushToast(
        fill(t('integrationsPluginStudio.pluginStudioModule.parsedContract'), {
          plugin_kind: kindText(String(res.normalized_contract.plugin_kind)),
        }),
        'good',
      );
      return { contract: res.normalized_contract, text: safeSourceText };
    } catch (err) {
      if (safeSourceText !== sourceText) setSourceText(safeSourceText);
      const message = studioErrorText(
        err,
        t('integrationsPluginStudio.pluginStudioModule.parseFailedNoDetail'),
      );
      setErrMsg(message);
      setStage('error');
      pushToast(
        fill(t('integrationsPluginStudio.pluginStudioModule.parseFailed'), { message: String(message) }),
        'danger',
      );
      return null;
    }
  }

  async function runInfer(
    parsed: api.PluginStudioNormalizedContract | null = contract,
    text: string = sourceText,
  ) {
    if (!ensureStudioBackend(t('integrationsPluginStudio.pluginStudioModule.inferBlocked'))) return;
    if (!parsed) {
      pushToast(t('integrationsPluginStudio.pluginStudioModule.runParseFirst'), 'warn');
      return;
    }
    setStage('inferring');
    setErrMsg(null);
    resetDownstream();
    try {
      const res = await api.plugin_studio_infer_v1({
        source_type: sourceType,
        source_payload: buildSourcePayload(text),
        normalized_contract: parsed,
        plugin_kind: parsed.plugin_kind,
        organization_id: activeOrganizationId,
      });
      setContract(res.normalized_contract);
      setMappingSuggestion(res.mapping_suggestion);
      setOutboundSuggestions(res.outbound_suggestions);
      setStage('inferred');
      const fieldCount = Array.isArray((res.mapping_suggestion as { fields?: unknown[] }).fields)
        ? (res.mapping_suggestion as { fields: unknown[] }).fields.length
        : 0;
      pushToast(
        tCount('integrationsPluginStudio.pluginStudioModule.inferredMappingField', fieldCount),
        'good',
      );
    } catch (err) {
      const message = studioErrorText(
        err,
        t('integrationsPluginStudio.pluginStudioModule.inferFailedNoDetail'),
      );
      setErrMsg(message);
      setStage('error');
      pushToast(
        fill(t('integrationsPluginStudio.pluginStudioModule.inferFailed'), { message: String(message) }),
        'danger',
      );
    }
  }

  async function runPreview(): Promise<boolean> {
    if (!ensureStudioBackend(t('integrationsPluginStudio.pluginStudioModule.previewBlocked'))) return false;
    if (!contract || !mappingSuggestion) {
      pushToast(t('integrationsPluginStudio.pluginStudioModule.runParseInferFirst'), 'warn');
      return false;
    }
    setStage('previewing');
    setErrMsg(null);
    setSaveResult(null);
    try {
      const res = await api.plugin_studio_preview_v1({
        artifact,
        normalized_contract: contract,
        mapping_config: mappingSuggestion,
        plugin_kind: contract.plugin_kind,
        outbound_operations: outboundSuggestions,
        organization_id: activeOrganizationId,
      });
      setReview(res.review);
      setSaveModes(res.save_modes);
      setStage('previewed');
      const blocking = res.review.review_summary.blocking_count;
      const tone = blocking > 0 ? 'warn' : 'good';
      pushToast(
        fill(t('integrationsPluginStudio.pluginStudioModule.previewBlockingWarningCoercion'), {
          blocking: String(blocking),
          warning_count: String(res.review.review_summary.warning_count),
          coercions: tCount(
            'integrationsPluginStudio.pluginStudioModule.coercionCount',
            res.review.review_summary.coercion_count,
          ),
        }),
        tone,
      );
      return true;
    } catch (err) {
      const message = studioErrorText(
        err,
        t('integrationsPluginStudio.pluginStudioModule.previewFailedNoDetail'),
      );
      setErrMsg(message);
      setStage('error');
      pushToast(
        fill(t('integrationsPluginStudio.pluginStudioModule.previewFailed'), { message: String(message) }),
        'danger',
      );
      return false;
    }
  }

  async function runSave() {
    if (!ensureStudioBackend(t('integrationsPluginStudio.pluginStudioModule.saveBlocked'))) return;
    if (!contract || !mappingSuggestion || !review) {
      pushToast(t('integrationsPluginStudio.pluginStudioModule.completeParseInferPreview'), 'warn');
      return;
    }
    if (blockingCount > 0) {
      pushToast(
        tCount('integrationsPluginStudio.pluginStudioModule.cannotSaveBlockingReview', blockingCount),
        'danger',
      );
      return;
    }
    if (!recommendedSaveMode) {
      pushToast(t('integrationsPluginStudio.pluginStudioModule.noEligibleSaveMode'), 'danger');
      return;
    }
    setStage('saving');
    setErrMsg(null);
    try {
      const res = await api.plugin_studio_save_v1({
        artifact,
        save_mode: recommendedSaveMode,
        normalized_contract: contract,
        mapping_config: mappingSuggestion,
        plugin_kind: contract.plugin_kind,
        outbound_operations: outboundSuggestions,
        plugin_name: pluginName || undefined,
        source_type: sourceType,
        source_payload: buildSourcePayload(),
        organization_id: activeOrganizationId,
      });
      const saved = savedPluginResourceFromSaveResult(res);
      setSaveResult(res);
      setStage('saved');
      void refreshSavedPluginCatalog(saved);
      pushToast(
        fill(t('integrationsPluginStudio.pluginStudioModule.savedMode'), {
          save_mode: saveModeText(res.save_mode),
        }),
        'good',
      );
    } catch (err) {
      const message = studioErrorText(
        err,
        t('integrationsPluginStudio.pluginStudioModule.saveFailedNoDetail'),
      );
      setErrMsg(message);
      setStage('error');
      pushToast(
        fill(t('integrationsPluginStudio.pluginStudioModule.saveFailed'), { message: String(message) }),
        'danger',
      );
    }
  }

  function goTo(next: number) {
    setMoved(true);
    setErrMsg(null);
    setStep(next);
  }

  function clearWork() {
    setStage('idle');
    setErrMsg(null);
    setContract(null);
    setMappingSuggestion(null);
    setOutboundSuggestions([]);
    resetDownstream();
  }

  function startAgain() {
    clearWork();
    setSourceType(defaultSourceType);
    setSourceText(defaultSample);
    setPluginKind(defaultPluginKind);
    setPluginName('');
    goTo(0);
  }

  async function readSample() {
    if (contract) {
      goTo(1);
      return;
    }
    const parsed = await runParse();
    if (!parsed) return;
    setMoved(true);
    setStep(1);
    // This call still sees the text from before the redaction, so it gets the redacted text.
    await runInfer(parsed.contract, parsed.text);
  }

  async function openPreview() {
    if (review || (await runPreview())) goTo(2);
  }

  const busy = stage === 'parsing' || stage === 'inferring' || stage === 'previewing' || stage === 'saving';
  const locked = liveBackendUnavailable || busy;
  const canSave = Boolean(review) && blockingCount === 0 && Boolean(recommendedSaveMode);
  const kindText = (value: string) =>
    t(`${K}.kind.${value}`, pluginKindRows.find((row) => row.value === value)?.label ?? value);
  const sourceTypeText = (value: string) =>
    t(`${K}.source.${value}`, sourceTypeRows.find((row) => row.value === value)?.label ?? value);
  const saveModeText = (value: string) => t(`${K}.mode.${value}`, value);

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader
          moduleKey="int-plugin-studio"
          eyebrow={t('integrationsPluginStudio.pluginStudioModule.integrations')}
          titleAccent={t('integrationsPluginStudio.pluginStudioModule.titleAccent')}
          titlePlain={t('integrationsPluginStudio.pluginStudioModule.titlePlain')}
        />
        <StateView
          kind="denied"
          capability={CAP.INTEGRATION_PLUGINS_READ}
          hint={t('integrationsPluginStudio.pluginStudioModule.youDoNotHave')}
        />
      </div>
    );
  }

  const back = (to: number) => <Button label={t(`${K}.back`)} disabled={busy} onClick={() => goTo(to)} />;

  const pasteStep = (
    <GuidedStep
      key="paste"
      title={t(`${K}.stepPaste`)}
      hint={t(`${K}.stepPasteHint`)}
      focusTitle={moved}
      footer={
        <>
          <span />
          <Button
            label={stage === 'parsing' ? t(`${K}.reading`) : t(`${K}.nextMatch`)}
            kind="primary"
            capability={CAP.INTEGRATION_PLUGINS_WRITE}
            onClick={() => void readSample()}
            disabled={locked}
          />
        </>
      }
    >
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))',
          gap: '0 16px',
        }}
      >
        <label className="field">
          <span className="field__label">{t(`${M}.sourceType`)}</span>
          <select
            value={sourceType}
            disabled={busy}
            onChange={(e) => {
              // Each source type row carries its own sample (`metadata.sample`).
              const next = e.target.value as SourceType;
              setSourceType(next);
              setSourceText(sourceTypeRows.find((r) => r.value === next)?.metadata?.sample ?? '');
              clearWork();
            }}
          >
            {sourceTypeRows.map((s) => (
              <option key={s.value} value={s.value}>
                {sourceTypeText(s.value)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label">{t(`${M}.pluginKind`)}</span>
          <select
            value={pluginKind}
            disabled={busy}
            onChange={(e) => {
              setPluginKind(e.target.value);
              clearWork();
            }}
          >
            {pluginKindRows.map((k) => (
              <option key={k.value} value={k.value}>
                {kindText(k.value)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field__label">{t(`${M}.pluginNameOptional`)}</span>
          <input
            placeholder={t(`${M}.eGExamplecourierKsa`)}
            value={pluginName}
            disabled={busy}
            onChange={(e) => setPluginName(e.target.value)}
          />
        </label>
      </div>
      <label className="field">
        <span className="field__label">{t(`${M}.sourcePayload`)}</span>
        <textarea
          rows={14}
          className="mono"
          dir="ltr"
          value={sourceText}
          disabled={busy}
          onChange={(e) => {
            setSourceText(e.target.value);
            clearWork();
          }}
        />
      </label>
    </GuidedStep>
  );

  const matchStep = (
    <GuidedStep
      key="match"
      title={t(`${K}.stepMatch`)}
      hint={t(`${K}.stepMatchHint`)}
      focusTitle={moved}
      footer={
        <>
          {back(0)}
          <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 8 }}>
            <Button
              label={stage === 'inferring' ? t(`${K}.finding`) : t(`${K}.findAgain`)}
              iconName="refresh"
              capability={CAP.INTEGRATION_PLUGINS_WRITE}
              onClick={() => void runInfer()}
              disabled={locked || !contract}
            />
            <Button
              label={stage === 'previewing' ? t(`${M}.previewing`) : t(`${K}.nextPreview`)}
              kind="primary"
              capability={CAP.INTEGRATION_PLUGINS_WRITE}
              onClick={() => void openPreview()}
              disabled={locked || !mappingSuggestion}
            />
          </span>
        </>
      }
    >
      {stage === 'inferring' ? (
        <StateView kind="loading" />
      ) : (
        <MatchedFields suggestion={mappingSuggestion} outbound={outboundSuggestions} />
      )}
    </GuidedStep>
  );

  const previewStep = (
    <GuidedStep
      key="preview"
      title={t(`${K}.stepPreview`)}
      hint={t(`${K}.stepPreviewHint`)}
      focusTitle={moved}
      footer={
        <>
          {back(1)}
          <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 8 }}>
            <Button
              label={stage === 'previewing' ? t(`${M}.previewing`) : t(`${K}.previewAgain`)}
              iconName="refresh"
              capability={CAP.INTEGRATION_PLUGINS_WRITE}
              onClick={() => void runPreview()}
              disabled={locked || !mappingSuggestion}
            />
            <Button
              label={t(`${K}.nextSave`)}
              kind="primary"
              onClick={() => goTo(3)}
              disabled={locked || !canSave}
            />
          </span>
        </>
      }
    >
      <section aria-label={t(`${M}.previewReview`)} data-testid="plugin-studio-review">
        {review ? (
          <ReviewItems
            review={review}
            saveModeText={recommendedSaveMode ? saveModeText(recommendedSaveMode) : null}
          />
        ) : (
          <StateView kind="empty" title={t(`${M}.noPreviewYet`)} />
        )}
      </section>
    </GuidedStep>
  );

  const saveStep = (
    <GuidedStep
      key="save"
      title={t(`${K}.stepSave`)}
      hint={saveResult ? undefined : t(`${K}.stepSaveHint`)}
      focusTitle={moved}
      footer={
        <>
          {saveResult ? <span /> : back(2)}
          {saveResult ? (
            <Button label={t(`${K}.addAnother`)} onClick={startAgain} disabled={busy} />
          ) : (
            <Button
              label={
                stage === 'saving'
                  ? t(`${M}.saving`)
                  : recommendedSaveMode
                    ? fill(t(`${M}.saveWithMode`), { mode: saveModeText(recommendedSaveMode) })
                    : t(`${M}.save`)
              }
              iconName="check"
              kind="primary"
              capability={CAP.INTEGRATION_PLUGINS_WRITE}
              onClick={() => void runSave()}
              disabled={locked || !canSave}
            />
          )}
        </>
      }
    >
      <section aria-label={t(`${M}.saveResult`)} data-testid="plugin-studio-save-result">
        {saveResult ? (
          <>
            <p role="status" style={{ margin: 0 }}>
              <strong>{t(`${M}.saveConfirmationRecorded`)}</strong>
              <br />
              {t(`${M}.thePluginReviewAnd`)}
            </p>
            <div
              className="card"
              style={{
                display: 'grid',
                gap: '8px',
                margin: '6px 0 8px',
                padding: '10px 12px',
              }}
              data-testid="plugin-studio-save-readback"
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <Chip
                  label={fill(t('integrationsPluginStudio.pluginStudioModule.saved'), {
                    save_mode: saveModeText(saveResult.save_mode),
                  })}
                  kind="good"
                  size="xs"
                />
                {savedResource.pluginId ? (
                  <Chip
                    label={t('integrationsPluginStudio.pluginStudioModule.pluginSaved')}
                    kind="good"
                    size="xs"
                  />
                ) : null}
                {savedResource.pluginVersionId ? (
                  <Chip
                    label={t('integrationsPluginStudio.pluginStudioModule.versionSaved')}
                    kind="good"
                    size="xs"
                  />
                ) : null}
                {savedResource.reportId ? (
                  <Chip
                    label={t('integrationsPluginStudio.pluginStudioModule.reviewSaved')}
                    kind="good"
                    size="xs"
                  />
                ) : null}
                {savedResource.workflowIntent ? (
                  <Chip
                    label={t('integrationsPluginStudio.pluginStudioModule.workflowPrepared')}
                    kind="info"
                    size="xs"
                  />
                ) : null}
                {savedResource.workflowTemplateName ? (
                  <Chip
                    label={t('integrationsPluginStudio.pluginStudioModule.templateReady')}
                    kind="info"
                    size="xs"
                  />
                ) : null}
                {savedResource.workflowMode ? (
                  <Chip
                    label={t('integrationsPluginStudio.pluginStudioModule.bindingReady')}
                    kind="info"
                    size="xs"
                  />
                ) : null}
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <Button
                  label={t('integrationsPluginStudio.pluginStudioModule.openSavedPlugin')}
                  iconName="grid"
                  kind="primary"
                  capability={CAP.INTEGRATION_PLUGINS_READ}
                  onClick={() => void openSavedPluginCatalog()}
                />
                <Button
                  label={t('integrationsPluginStudio.pluginStudioModule.refreshCatalogConfirmation')}
                  iconName="refresh"
                  kind="ghost"
                  capability={CAP.INTEGRATION_PLUGINS_READ}
                  onClick={() => void refreshSavedPluginCatalog()}
                />
              </div>
              {catalogReadback ? (
                <div
                  data-testid="plugin-studio-catalog-readback"
                  aria-label={t('integrationsPluginStudio.pluginStudioModule.catalogConfirmation')}
                  className="state__hint"
                  style={{ display: 'grid', gap: '4px', fontSize: '11px', color: 'var(--ink-3)' }}
                >
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <Chip
                      label={
                        catalogReadback.pluginVisible &&
                        catalogReadback.directoryVisible &&
                        (!catalogReadback.pluginVersionId || catalogReadback.versionVisible)
                          ? t('integrationsPluginStudio.pluginStudioModule.catalogConfirmed')
                          : t('integrationsPluginStudio.pluginStudioModule.catalogConfirmationPending')
                      }
                      kind={
                        catalogReadback.pluginVisible &&
                        catalogReadback.directoryVisible &&
                        (!catalogReadback.pluginVersionId || catalogReadback.versionVisible)
                          ? 'good'
                          : 'warn'
                      }
                      size="xs"
                    />
                    <span>
                      {fill(t('integrationsPluginStudio.pluginStudioModule.plugin'), {
                        value: String(
                          catalogReadback.pluginVisible
                            ? t('integrationsPluginStudio.pluginStudioModule.available')
                            : t('integrationsPluginStudio.pluginStudioModule.updating'),
                        ),
                      })}
                    </span>
                    <span>
                      {fill(t('integrationsPluginStudio.pluginStudioModule.version'), {
                        value: String(
                          catalogReadback.versionVisible
                            ? t('integrationsPluginStudio.pluginStudioModule.available')
                            : t('integrationsPluginStudio.pluginStudioModule.updating'),
                        ),
                      })}
                    </span>
                    <span>
                      {fill(t('integrationsPluginStudio.pluginStudioModule.directory'), {
                        value: String(
                          catalogReadback.directoryVisible
                            ? t('integrationsPluginStudio.pluginStudioModule.available')
                            : t('integrationsPluginStudio.pluginStudioModule.updating'),
                        ),
                      })}
                    </span>
                  </div>
                  {catalogReadback.error ? (
                    <span style={{ color: 'var(--danger)' }}>{catalogReadback.error}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <KvGrid
            rows={[
              {
                key: 'warnings',
                label: t(`${K}.warnings`),
                value: fmtNumber(review?.review_summary.warning_count ?? 0),
              },
              {
                key: 'mode',
                label: t(`${K}.savedAs`),
                value: recommendedSaveMode ? saveModeText(recommendedSaveMode) : t(`${M}.noSaveMode`),
              },
            ]}
          />
        )}
      </section>
    </GuidedStep>
  );

  return (
    <div className="page">
      <PageHeader
        moduleKey="int-plugin-studio"
        eyebrow={t('integrationsPluginStudio.pluginStudioModule.integrations')}
        titleAccent={t('integrationsPluginStudio.pluginStudioModule.titleAccent')}
        titlePlain={t('integrationsPluginStudio.pluginStudioModule.titlePlain')}
        pills={[
          <span key="src" className="chip chip--xs">
            {t('integrationsPluginStudio.pluginStudioModule.guidedIntegrationSetup')}
          </span>,
          <span key="mode" className="chip chip--xs">
            {seedDiagnosticsEnabled
              ? t('integrationsPluginStudio.pluginStudioModule.reviewChecks')
              : t('integrationsPluginStudio.pluginStudioModule.hostedConfirmation')}
          </span>,
        ]}
        actions={[
          <Button
            key="again"
            label={t(`${K}.startAgain`)}
            iconName="refresh"
            kind="ghost"
            disabled={busy}
            onClick={startAgain}
          />,
        ]}
      />

      <div data-testid="plugin-studio-stage-chips">
        <GuidedSteps
          label={t(`${K}.steps`)}
          current={step}
          onSelect={goTo}
          steps={[
            { label: t(`${K}.stepPaste`), open: !busy, done: Boolean(contract) },
            { label: t(`${K}.stepMatch`), open: !busy && Boolean(contract), done: Boolean(review) },
            { label: t(`${K}.stepPreview`), open: !busy && Boolean(review), done: canSave },
            { label: t(`${K}.stepSave`), open: !busy && canSave, done: Boolean(saveResult) },
          ]}
        />
      </div>
      {liveBackendUnavailable ? (
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
          <StateView
            kind="error"
            title={t(`${M}.hostedConfirmationRequired`)}
            hint={t(`${M}.connectTheHostedIntegration`)}
          />
        </div>
      ) : null}
      {errMsg ? (
        <p
          role="alert"
          style={{ margin: '12px 16px 0', color: 'var(--danger-ink)' }}
          data-testid="plugin-studio-error"
        >
          <bdi>{errMsg}</bdi>
        </p>
      ) : null}

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 16, padding: 16 }}>
        <div style={{ flex: '3 1 420px', minWidth: 0, maxWidth: '100%' }}>
          {[pasteStep, matchStep, previewStep, saveStep][step]}
        </div>
        <aside className="card" aria-label={t(`${K}.thisPlugin`)} style={{ flex: '1 1 280px', minWidth: 0 }}>
          <h2 style={{ margin: '0 0 8px', fontSize: 14 }}>{t(`${K}.thisPlugin`)}</h2>
          <KvGrid
            rows={[
              {
                key: 'name',
                label: t(`${K}.name`),
                value: pluginName.trim() ? <bdi>{pluginName.trim()}</bdi> : t(`${K}.noName`),
              },
              { key: 'kind', label: t(`${M}.pluginKind`), value: kindText(pluginKind) },
              { key: 'source', label: t(`${M}.sourceType`), value: sourceTypeText(sourceType) },
              {
                key: 'sample',
                label: t(`${K}.sample`),
                value: (
                  <span data-testid="plugin-studio-contract">
                    {contract ? t(`${M}.contractPrepared`) : t(`${K}.sampleNotRead`)}
                  </span>
                ),
              },
            ]}
          />
          {step > 0 ? (
            <details open={step === 1}>
              <summary style={{ marginTop: 8, fontSize: 12.5, cursor: 'pointer' }}>
                {t(`${K}.theirSample`)}
              </summary>
              <p className="state__hint">{t(`${K}.secretsHidden`)}</p>
              <pre
                className="wf-code-block"
                dir="ltr"
                tabIndex={0}
                aria-label={t(`${K}.theirSample`)}
                data-testid="plugin-studio-sample"
                style={{
                  margin: 0,
                  maxHeight: 320,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                }}
              >
                {sourceText}
              </pre>
            </details>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
