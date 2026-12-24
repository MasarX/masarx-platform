// integrations/webhook-tester.tsx — webhook-receiver tester.
// Backed by:
//   - integration_plugins (read) — supabase/migrations/202602220010_integration_plugin_control_plane_v1.sql
//   - api.runPluginTest (data-source seam → backend plugin diagnostic RPC)
//   - api.runWebhookReceiverTest (real webhook-receiver POST for intake proof)
//   - canonical webhook trace step shape: { name, ms, ok, ...meta }
//
// Two ways to test, one tab each: check the plugin (diagnostic RPC, rerun, expected
// outcome) or send a real test through the receiver. The result sits beside the form.
//   - The outcome select overrides the shown response in seed mode; live mode needs a
//     linked webhook_inbox row and persists through webhook_inbox_force_status_v1.
//
// All data shown is derived from real backend response — no fictional fields.
// See apps/console-v2/__audit__/I/{backend-evidence,user-flows,market-benchmark}.md.

import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import {
  useResourceList,
  useReplayWebhookInbox,
  useForceWebhookInboxStatus,
} from '@/lib/queries';
import { useCapability, useIdentity } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import * as api from '@/lib/api';
import { lookupRow } from '@/lib/api';
import type { ChipKind } from '@/components/Chip';
import { useDrawer } from '@/hooks/useOverlay';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { openShipmentContextDrawer } from '@/modules/operate/shipments';
import {
  buildRequestEnvelope,
  buildResponseEnvelope,
  type ForcedStatus,
  type TraceStep,
} from './_webhook-tester/envelopes';
import {
  formatTraceStepLabel,
  guardReceiverShipmentReadback,
  hasReceiverShipmentReadback,
  humanizeReceiverOutcome,
  isReceiverFailedStatus,
  linkedReplayOutcomeLabel,
  receiverEventReference,
  receiverOutcomeTone,
  receiverOutcomeValue,
  receiverPostToast,
  type ReceiverFailure,
  type ReceiverResult,
} from './_webhook-tester/receiver';
import { buildCurlCommand } from './_webhook-tester/curl';
import { ReceiverEvidence, ReceiverFailureDetails, ReceiverInboxEventDrawerBody } from './_webhook-tester/ReceiverPanels';
import { formatWebhookReplayToast, webhookReplayWasPreserved } from './_webhook-replay-outcome';
import { redactSensitiveText } from '@/lib/operator-redaction';
import {
  clearExternalIntakeSourceToken,
  peekExternalIntakeSourceToken,
} from '@/lib/external-intake-token-handoff';
import { ExternalIntakeWorkspaceToolbar } from './ExternalIntakeWorkspaceToolbar';
import { IntakeTabs } from './IntakeTabs';
import { readUrlParam } from '@/lib/url-params';
import { fill, useI18n } from '@/lib/i18n';

interface IntegrationPlugin extends Record<string, unknown> {
  id: string;
  name: string;
  version: string;
  vendor?: string;
}

interface WebhookSourceDirectoryRow extends Record<string, unknown> {
  id: string;
  source_label?: string | null;
  name?: string | null;
  source_identifier?: string | null;
}

interface TraceResult {
  duration_ms: number;
  steps: TraceStep[];
}

interface LookupValueRow extends Record<string, unknown> {
  id: string;
  value: string;
  label?: string | null;
  is_default?: boolean;
  metadata?: {
    payload?: unknown;
  } | null;
}

type TestMode = 'plugin' | 'receiver';
type ReceiverDirectoryReadbackRow = Record<string, unknown>;
interface LinkedInboxContextRow extends Record<string, unknown> {
  id: string;
  source_label?: string | null;
  source_identifier?: string | null;
  provider_type_label?: string | null;
  mapping_config_id?: string | null;
  mapping_label?: string | null;
  mapping_target?: string | null;
  mapping_version?: number | null;
  processing_status?: string | null;
  workflow_run_id?: string | null;
  shipment_id?: string | null;
  tracking_number?: string | null;
  replay_count?: number | null;
  error_message?: string | null;
}
const RECEIVER_READBACK_REFRESH_TIMEOUT_MS = 120_000;
const RECEIVER_READBACK_REFRESH_INTERVAL_MS = 2_000;
const RECEIVER_AUTH_REJECTION_READBACK_TIMEOUT_MS = 45_000;
const RECEIVER_AUTH_REJECTION_READBACK_INTERVAL_MS = 1_000;
const RECEIVER_INBOX_CACHE_RESOURCES = ['webhook_inbox', 'webhook_inbox_directory'] as const;
const PERMISSION_DENIED_PATTERN =
  /42501|permission denied|capability denied|requires .*permission|requires .*capability/i;
const RECEIVER_IDEMPOTENCY_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// so the operator sees a clean editable buffer rather than seed leakage.


export function resolveWebhookSamplePayload(rows: LookupValueRow[] | undefined): string | null {
  if (!rows?.length) return null;
  const defaultRow = rows.find((r) => r.is_default);
  const row = defaultRow ?? rows[0];
  const payload = row?.metadata?.payload;
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') return JSON.stringify(payload, null, 2);
  return null;
}

export type WebhookSampleTemplateContext = {
  idempotency_key: string;
  event_id: string;
  timestamp_iso: string;
  shipment_external_id: string;
  shipment_reference_number: string;
  recipient_external_id: string;
  recipient_phone: string;
  recipient_email: string;
};

function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start++;
  while (end > start && value[end - 1] === '-') end--;
  return value.slice(start, end);
}

function sampleTokenBase(idempotencyKey: string): string {
  const trimmed = idempotencyKey.trim() || `console-v2-${Date.now()}`;
  return trimHyphens(trimmed.replace(/[^A-Za-z0-9_-]+/g, '-')).slice(0, 72) || 'console-v2-sample';
}

export function createReceiverIdempotencyKey(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return randomUuid;
  const timestampHex = Date.now().toString(16).padStart(12, '0').slice(-12);
  const randomHex = Math.random().toString(16).slice(2).padEnd(20, '0').slice(0, 20);
  return `${timestampHex.slice(0, 8)}-${timestampHex.slice(8, 12)}-4${randomHex.slice(0, 3)}-8${randomHex.slice(3, 6)}-${randomHex.slice(6, 18)}`;
}

function isReceiverIdempotencyKeyValid(value: string): boolean {
  return RECEIVER_IDEMPOTENCY_KEY_PATTERN.test(value.trim());
}

export function buildWebhookSampleTemplateContext(
  idempotencyKey: string,
  now: Date = new Date(),
): WebhookSampleTemplateContext {
  const base = sampleTokenBase(idempotencyKey);
  const numericTail = base.replace(/\D/g, '').slice(-8).padStart(8, '0');
  const emailToken = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'sample';
  return {
    idempotency_key: base,
    event_id: base,
    timestamp_iso: now.toISOString(),
    shipment_external_id: `${base}-ORDER`,
    shipment_reference_number: `${base}-REF`,
    recipient_external_id: `${base}-REC`,
    recipient_phone: `+9665${numericTail}`,
    recipient_email: `recipient+${emailToken}@example.com`,
  };
}

export function renderWebhookSamplePayloadTemplate(
  template: string,
  context: WebhookSampleTemplateContext,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) => {
    const value = context[key as keyof WebhookSampleTemplateContext];
    return typeof value === 'string' ? value : match;
  });
}

export function isRenderedWebhookSamplePayload(
  current: string,
  template: string,
  idempotencyKey: string,
): boolean {
  const trimmed = current.trim();
  if (!trimmed) return true;
  if (trimmed === template.trim()) return true;
  const context = buildWebhookSampleTemplateContext(idempotencyKey);
  try {
    const parsed = JSON.parse(trimmed) as { event?: { timestamp?: unknown } };
    if (typeof parsed?.event?.timestamp === 'string' && parsed.event.timestamp.trim()) {
      context.timestamp_iso = parsed.event.timestamp;
    }
  } catch {
    // Non-JSON payloads are compared directly against the rendered template.
  }
  return trimmed === renderWebhookSamplePayloadTemplate(template, context).trim();
}

function isPermissionDeniedError(error: unknown): boolean {
  return PERMISSION_DENIED_PATTERN.test(error instanceof Error ? error.message : String(error ?? ''));
}

function receiverString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function receiverNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function receiverBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function receiverWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = globalThis.setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        globalThis.clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
  });
}

function buildReceiverAuthRejectionResult(row: ReceiverDirectoryReadbackRow, idempotencyKey: string): ReceiverResult {
  const correlationId = receiverString(row.correlation_id) ?? idempotencyKey;
  const failureCode = receiverString(row.failure_code);
  const failureMessage = receiverString(row.failure_message) ?? failureCode ?? 'Unauthorized webhook source';
  const httpStatus = receiverNumber(row.http_status) ?? 401;
  return {
    ok: true,
    receiver_status: httpStatus,
    correlation_id: correlationId,
    idempotency_key: idempotencyKey,
    ack_outcome: 'auth_rejected',
    response_outcome: 'auth_rejected',
    ack_status_code: httpStatus,
    ack_reason: failureMessage,
    workflow_run_id: null,
    followup_workflow_run_id: null,
    webhook_id: null,
    canonical_intent: null,
    webhook_processing_status: 'auth_rejected',
    source_label: receiverString(row.source_label) ?? null,
    source_identifier: receiverString(row.source_identifier) ?? null,
    provider_type_label: null,
    mapping_config_id: null,
    mapping_label: null,
    mapping_target: null,
    mapping_version: null,
    mapping_rules_count: null,
    error_message: failureMessage,
    is_terminal: true,
    is_actionable: false,
    shipment_id: null,
    tracking_number: null,
    auth_rejection_id: receiverString(row.id) ?? null,
    auth_rejection_failure_code: failureCode,
    auth_rejection_failure_message: failureMessage,
    auth_rejection_http_status: httpStatus,
    auth_rejection_source_label: receiverString(row.source_label) ?? null,
    auth_rejection_source_identifier: receiverString(row.source_identifier) ?? null,
    auth_rejection_source_resolved: receiverBoolean(row.source_resolved),
    auth_rejection_token_fingerprint: null,
    auth_rejection_rejection_class: receiverString(row.rejection_class) ?? null,
    response: {
      status: 'auth_rejected',
      correlation_id: correlationId,
      idempotency_key: idempotencyKey,
    },
    workflow_steps: [],
  };
}

async function waitForReceiverAuthRejectionReadback(
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<ReceiverResult | null> {
  const deadline = Date.now() + RECEIVER_AUTH_REJECTION_READBACK_TIMEOUT_MS;
  while (!signal?.aborted && Date.now() <= deadline) {
    const readback = await api.ui_list_resource_v1<ReceiverDirectoryReadbackRow>(
      'webhook_auth_rejections',
      {
        filter: { correlation_id: idempotencyKey },
        page_size: 1,
      },
    );
    const row = readback.rows[0];
    if (row) return buildReceiverAuthRejectionResult(row, idempotencyKey);
    if (signal?.aborted || Date.now() >= deadline) break;
    await receiverWait(RECEIVER_AUTH_REJECTION_READBACK_INTERVAL_MS, signal);
  }
  return null;
}

function mergeReceiverDirectoryReadback(
  current: ReceiverResult,
  row: ReceiverDirectoryReadbackRow,
  missingShipmentMessage: string,
): ReceiverResult {
  return guardReceiverShipmentReadback({
    ...current,
    webhook_id: receiverString(row.id) ?? current.webhook_id ?? null,
    canonical_intent: receiverString(row.canonical_intent) ?? current.canonical_intent ?? null,
    webhook_processing_status:
      receiverString(row.processing_status) ?? current.webhook_processing_status ?? null,
    source_label: receiverString(row.source_label) ?? current.source_label ?? null,
    source_identifier: receiverString(row.source_identifier) ?? current.source_identifier ?? null,
    provider_type_label: receiverString(row.provider_type_label) ?? current.provider_type_label ?? null,
    mapping_config_id: receiverString(row.mapping_config_id) ?? current.mapping_config_id ?? null,
    mapping_label: receiverString(row.mapping_label) ?? current.mapping_label ?? null,
    mapping_target: receiverString(row.mapping_target) ?? current.mapping_target ?? null,
    mapping_version: receiverNumber(row.mapping_version) ?? current.mapping_version ?? null,
    mapping_rules_count: receiverNumber(row.mapping_rules_count) ?? current.mapping_rules_count ?? null,
    idempotency_key: receiverString(row.idempotency_key) ?? current.idempotency_key ?? null,
    ack_outcome: receiverString(row.ack_outcome) ?? current.ack_outcome ?? null,
    response_outcome: receiverString(row.response_outcome) ?? current.response_outcome ?? null,
    ack_status_code: receiverNumber(row.ack_status_code) ?? current.ack_status_code ?? null,
    ack_reason: receiverString(row.ack_reason) ?? current.ack_reason ?? null,
    error_message: receiverString(row.error_message) ?? current.error_message ?? null,
    is_terminal:
      typeof row.is_terminal === 'boolean' ? row.is_terminal : current.is_terminal ?? null,
    is_actionable:
      typeof row.is_actionable === 'boolean' ? row.is_actionable : current.is_actionable ?? null,
    shipment_id: receiverString(row.shipment_id) ?? current.shipment_id ?? null,
    tracking_number: receiverString(row.tracking_number) ?? current.tracking_number ?? null,
  }, missingShipmentMessage);
}

async function refreshReceiverDirectoryReadback(
  current: ReceiverResult,
  idempotencyKey: string,
  missingShipmentMessage: string,
): Promise<ReceiverResult | null> {
  const filters = [
    current.webhook_id ? { id: current.webhook_id } : null,
    current.workflow_run_id ? { workflow_run_id: current.workflow_run_id } : null,
    idempotencyKey.trim() ? { idempotency_key: idempotencyKey.trim() } : null,
    current.correlation_id ? { correlation_id: current.correlation_id } : null,
  ].filter(Boolean) as Array<Record<string, unknown>>;
  const seen = new Set<string>();
  for (const filter of filters) {
    const key = JSON.stringify(filter);
    if (seen.has(key)) continue;
    seen.add(key);
    const readback = await api.ui_list_resource_v1<ReceiverDirectoryReadbackRow>(
      'webhook_inbox_directory',
      {
        filter,
        page_size: 1,
      },
    );
    const row = readback.rows[0];
    if (row) return mergeReceiverDirectoryReadback(current, row, missingShipmentMessage);
  }
  return null;
}

// ---------- helpers (testable, exported for unit tests) ----------

// Cycle E P1 #8 closure (AGENTS.md §2 ZERO HARDCODING + §4 SSOT): canonical
// failure-class taxonomy lives in `lookups.trace_step_failure_class` with
// `metadata.http_status` per row. The trace emitter SHOULD populate
// `failure_class` on failed steps; when it does, the resolver below picks
// the canonical HTTP status code. Until the emitter ships, the legacy
// substring-on-step-name fallback below is the documented P3-deferred path
// (TODO: drop once `failure_class` is universally emitted).
/*
function _legacyDeriveResponseStatus(steps: TraceStep[]): number {
  if (!steps.length) return 0;
  const failed = steps.find((s) => !s.ok);
  if (!failed) return 200;

  // Canonical-first: read failure_class metadata when present.
  const failureClass = (failed as { failure_class?: string }).failure_class;
  if (failureClass) {
    const row = lookupRow('trace_step_failure_class', String(failureClass)) as
      | { metadata?: { http_status?: number } }
      | null;
    const code = row?.metadata?.http_status;
    if (typeof code === 'number') return code;
  }

  // TODO (P3-deferred): drop this substring fallback once the trace
  // emitter consistently populates `failure_class` from
  // `trace_step_failure_class`. Tracked in
  // __audit__/SCHEMA-DRIFT/INTEGRATIONS.md.
  const name = String(failed.name).toLowerCase();
  if (name.includes('parse') || name.includes('verify')) return 400;
  if (name.includes('validate') || name.includes('mapping')) return 422;
  return 500;
}

function _legacyBuildRequestEnvelope(plugin: IntegrationPlugin | undefined, payloadJson: string) {
  // Cycle E P3 #19 closure: surface absent plugin selection explicitly via
  // `<no-plugin>` rather than the silent `unknown` fallback that masked
  // the gap. Header still strips an empty x-webhook-source.
  const id = plugin?.id ?? '<no-plugin>';
  return {
    method: 'POST',
    url: `/webhook-receiver/${id}`,
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': '<uuid>',
      'x-webhook-source': plugin?.id ?? '',
    },
    body: payloadJson,
  };
}

function _legacyBuildResponseEnvelope(
  steps: TraceStep[],
  durationMs: number,
  forcedStatus: ForcedStatus,
) {
  const status = forcedStatus === 'auto' ? _legacyDeriveResponseStatus(steps) : Number(forcedStatus);
  const ok = status >= 200 && status < 300;
  const body =
    status === 0
      ? { ok: false, message: 'no run yet' }
      : ok
      ? { accepted: true, processed_steps: steps.length, duration_ms: durationMs }
      : {
          accepted: false,
          status,
          failed_step: steps.find((s) => !s.ok)?.name ?? null,
          duration_ms: durationMs,
        };
  return {
    status,
    ok,
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': '<uuid>',
      'x-trace-step-count': String(steps.length),
    },
    body,
  };
}

*/

// ---------- module ----------

export function WebhookTesterModule() {
  const { t, tCount, fmtNumber } = useI18n();
  const identity = useIdentity();
  const canReadWebhooks = useCapability(CAP.WEBHOOKS_READ);
  const canReadPluginDiagnostics = useCapability(CAP.INTEGRATION_PLUGINS_READ);
  const canAccessTester = canReadWebhooks || canReadPluginDiagnostics;
  const canRunPluginDiagnostics = useCapability(CAP.INTEGRATION_PLUGINS_TEST);
  // Receiver POST, linked inbox replay, and force status mutate webhook
  // resources; plugin diagnostics use the narrower integration plugin test cap.
  const canWriteWebhooks = useCapability(CAP.WEBHOOKS_WRITE);
  const seedDiagnosticsEnabled = api.isConsoleSeedModeEnabled();
  const liveBackendUnavailable = !seedDiagnosticsEnabled && !api.hasConsoleLiveBackend();
  const drawer = useDrawer();
  const go = useConsoleNavigator();
  const queryClient = useQueryClient();
  const tenantId = identity.currentTenantId();
  const pluginsListOpts = useMemo(
    () => (tenantId ? { filter: { organization_id: tenantId } } : undefined),
    [tenantId],
  );
  const readQueryOptions = useMemo(() => ({ enabled: canAccessTester }), [canAccessTester]);
  const pluginsQuery = useResourceList<IntegrationPlugin>(
    'integration_plugins',
    pluginsListOpts,
    readQueryOptions,
  );
  const samplePayloadQuery = useResourceList<LookupValueRow>('lookup_values', {
    filter: {
      category: 'webhook_sample_payload',
      status: 'active',
    },
    sort: { key: 'sort_order', dir: 'asc' },
    page_size: 50,
  }, readQueryOptions);
  const [requestedPluginId] = useState<string | null>(() => readUrlParam('plugin_id'));
  const [requestedSourceId] = useState<string | null>(() => readUrlParam('source_id'));
  const [linkedInboxId] = useState<string | null>(() => readUrlParam('inbox_id'));
  // A source handoff without a plugin is about the real receiver, so open there.
  const [mode, setMode] = useState<TestMode>(requestedSourceId && !requestedPluginId ? 'receiver' : 'plugin');
  const requestedSourceQueryOptions = useMemo(
    () => ({ enabled: canReadWebhooks && Boolean(requestedSourceId) }),
    [canReadWebhooks, requestedSourceId],
  );
  const requestedSourceQuery = useResourceList<WebhookSourceDirectoryRow>(
    'webhook_source_directory',
    requestedSourceId
      ? {
        filter: { id: requestedSourceId },
        page_size: 1,
      }
      : undefined,
    requestedSourceQueryOptions,
  );
  const linkedInboxQueryOptions = useMemo(
    () => ({ enabled: canReadWebhooks && Boolean(linkedInboxId) }),
    [canReadWebhooks, linkedInboxId],
  );
  const linkedInboxQuery = useResourceList<LinkedInboxContextRow>(
    'webhook_inbox_directory',
    linkedInboxId
      ? {
        filter: { id: linkedInboxId },
        page_size: 1,
      }
      : undefined,
    linkedInboxQueryOptions,
  );
  // W56-E — wrap in useMemo so the `?? []` fallback identity is stable across
  // renders; this lets the downstream useMemo (`activePlugin`) deps narrow to
  // the actual rows array instead of recomputing every render.
  const plugins = useMemo(() => pluginsQuery.data?.rows ?? [], [pluginsQuery.data]);
  const samplePayload = useMemo(
    () => resolveWebhookSamplePayload(samplePayloadQuery.data?.rows),
    [samplePayloadQuery.data],
  );
  const replayInbox = useReplayWebhookInbox();
  const forceInboxStatus = useForceWebhookInboxStatus();
  // Canonical forced-status options resolved through `webhook_forced_status`
  // lookup category (lib/seed-raw/lookups.js). Hardcoded array eliminated;
  // future tone/value updates flow through the canonical seed.
  const forcedStatusOptions = useMemo<Array<{ value: string; label?: string; tone?: string }>>(
    () => api.getLookups('webhook_forced_status') ?? [],
    [],
  );

  const [selectedPlugin, setSelectedPlugin] = useState<string>(requestedPluginId ?? '');
  const [payload, setPayload] = useState<string>('{}');
  const [trace, setTrace] = useState<TraceStep[]>([]);
  const [running, setRunning] = useState<boolean>(false);
  const [lastDuration, setLastDuration] = useState<number | null>(null);
  const [forcedStatus, setForcedStatus] = useState<ForcedStatus>('auto');
  const [replayCount, setReplayCount] = useState<number>(0);
  const [linkedReplayResult, setLinkedReplayResult] = useState<Record<string, unknown> | null>(null);
  const [receiverToken, setReceiverToken] = useState<string>('');
  const [receiverReplayToken, setReceiverReplayToken] = useState<string | null>(null);
  const [receiverSignature, setReceiverSignature] = useState<string>('');
  const [receiverIdempotencyKey, setReceiverIdempotencyKey] = useState<string>(() => createReceiverIdempotencyKey());
  const [repeatKeyOpen, setRepeatKeyOpen] = useState<boolean>(false);
  const [receiverRunning, setReceiverRunning] = useState<boolean>(false);
  const [receiverResult, setReceiverResult] = useState<ReceiverResult | null>(null);
  const [receiverReadbackRefreshing, setReceiverReadbackRefreshing] = useState<boolean>(false);
  const [receiverFailure, setReceiverFailure] = useState<ReceiverFailure | null>(null);
  function clearPluginRunEvidence() {
    setTrace([]);
    setLastDuration(null);
    setReplayCount(0);
    setLinkedReplayResult(null);
  }
  function clearReceiverPostEvidence() {
    setReceiverResult(null);
    setReceiverFailure(null);
    setReceiverReadbackRefreshing(false);
    setReceiverReplayToken(null);
  }
  function clearWebhookExecutionEvidence() {
    clearPluginRunEvidence();
    clearReceiverPostEvidence();
  }
  const receiverPendingMaterialization = Boolean(
    receiverResult &&
      !hasReceiverShipmentReadback(receiverResult) &&
      receiverResult.is_terminal !== true &&
      !isReceiverFailedStatus(receiverResult.webhook_processing_status),
  );
  const receiverTokenReady = receiverToken.trim().length > 0;

  useEffect(() => {
    const handoff = peekExternalIntakeSourceToken('webhook-tester');
    if (!handoff) return;
    setReceiverToken(handoff.token);
    setMode('receiver');
    setReceiverResult(null);
    setReceiverFailure(null);
    clearExternalIntakeSourceToken('webhook-tester');
    pushToast(
      handoff.source_name
        ? fill(t('integrationsWebhookTester.webhookTesterModule.loadedOneTimeToken'), { source_name: String(handoff.source_name) })
        : t('integrationsWebhookTester.webhookTesterModule.loadedOneTimeSource'),
      'good',
    );
  }, [t]);

  // Phase C5: when an operator opens the tester with a real `inbox_id`
  // (deep-link from /integrations/intake or Mapping remediation), Replay
  // routes to the canonical webhook_inbox_replay_v1 RPC instead of the
  // synthetic plugin trace, and the linked backend row remains visible before
  // another mutation is attempted.

  useEffect(() => {
    if (!plugins.length) return;
    if (requestedPluginId) {
      if (plugins.some((plugin) => plugin.id === requestedPluginId)) {
        if (selectedPlugin !== requestedPluginId) setSelectedPlugin(requestedPluginId);
        return;
      }
      if (selectedPlugin === requestedPluginId) setSelectedPlugin('');
      return;
    }
    if (!selectedPlugin || !plugins.some((plugin) => plugin.id === selectedPlugin)) {
      setSelectedPlugin(plugins[0]!.id);
    }
  }, [plugins, requestedPluginId, selectedPlugin]);

  useEffect(() => {
    if (!samplePayload) return;
    setPayload((current) => {
      const trimmed = current.trim();
      return trimmed === '' || trimmed === '{}'
        ? renderWebhookSamplePayloadTemplate(
            samplePayload,
            buildWebhookSampleTemplateContext(receiverIdempotencyKey),
          )
        : current;
    });
  }, [receiverIdempotencyKey, samplePayload]);

  useEffect(() => {
    if (
      !receiverResult ||
      receiverRunning ||
      receiverResult.is_terminal === true ||
      hasReceiverShipmentReadback(receiverResult) ||
      liveBackendUnavailable
    ) {
      setReceiverReadbackRefreshing(false);
      return undefined;
    }
    if (!receiverResult.webhook_id && !receiverResult.workflow_run_id && !receiverResult.correlation_id) {
      setReceiverReadbackRefreshing(false);
      return undefined;
    }

    let cancelled = false;
    let timer: number | undefined;
    const startedAt = Date.now();

    const poll = async (): Promise<void> => {
      if (cancelled) return;
      setReceiverReadbackRefreshing(true);
      try {
        const next = await refreshReceiverDirectoryReadback(receiverResult, receiverIdempotencyKey, t('integrationsWebhookTester.webhookTesterModule.missingShipmentConfirmation'));
        if (cancelled) return;
        if (next) {
          setReceiverResult(next);
          if (hasReceiverShipmentReadback(next) || next.is_terminal === true) {
            setReceiverReadbackRefreshing(false);
            if (hasReceiverShipmentReadback(next)) {
              pushToast(
                fill(t('integrationsWebhookTester.webhookTesterModule.receiverShipmentConfirmed'), { value: String(next.tracking_number ?? next.shipment_id) }),
                'good',
              );
            }
            return;
          }
        }
      } catch {
        // Keep accepted receiver evidence visible while the bounded readback loop
        // continues against the canonical inbox directory.
      }

      if (Date.now() - startedAt < RECEIVER_READBACK_REFRESH_TIMEOUT_MS) {
        timer = window.setTimeout(() => void poll(), RECEIVER_READBACK_REFRESH_INTERVAL_MS);
      } else {
        setReceiverReadbackRefreshing(false);
      }
    };

    timer = window.setTimeout(() => void poll(), RECEIVER_READBACK_REFRESH_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [
    liveBackendUnavailable,
    receiverIdempotencyKey,
    receiverResult,
    receiverRunning,
    t,
  ]);

  const activePlugin = useMemo(
    () => plugins.find((p) => p.id === selectedPlugin),
    [plugins, selectedPlugin],
  );
  const requestedPluginMissing = Boolean(
    requestedPluginId &&
      plugins.length > 0 &&
      !plugins.some((plugin) => plugin.id === requestedPluginId),
  );
  const requestedSource = requestedSourceQuery.data?.rows?.[0] ?? null;
  const requestedSourceLabel =
    receiverString(requestedSource?.source_label) ??
    receiverString(requestedSource?.name) ??
    receiverString(requestedSource?.source_identifier) ??
    requestedSourceId;
  const linkedInboxContext = linkedInboxQuery.data?.rows?.[0] ?? null;
  const linkedInboxSourceLabel =
    receiverString(linkedInboxContext?.source_label) ??
    receiverString(linkedInboxContext?.source_identifier) ??
    t('intakeScreens.webhookTest.webhookSource');
  const linkedInboxMappingLabel =
    receiverString(linkedInboxContext?.mapping_label) ??
    receiverString(linkedInboxContext?.mapping_config_id) ??
    null;

  const responseEnvelope = useMemo(
    () => buildResponseEnvelope(trace, lastDuration ?? 0, seedDiagnosticsEnabled ? forcedStatus : 'auto', t),
    [trace, lastDuration, forcedStatus, seedDiagnosticsEnabled, t],
  );

  async function refreshReceiverInboxCaches() {
    await Promise.all(
      RECEIVER_INBOX_CACHE_RESOURCES.flatMap((resource) => [
        queryClient.invalidateQueries({ queryKey: ['list', resource], refetchType: 'active' }),
        queryClient.invalidateQueries({ queryKey: ['lists_by_filters', resource], refetchType: 'active' }),
      ]),
    );
    await Promise.all(
      RECEIVER_INBOX_CACHE_RESOURCES.flatMap((resource) => [
        queryClient.refetchQueries({ queryKey: ['list', resource], type: 'active' }),
        queryClient.refetchQueries({ queryKey: ['lists_by_filters', resource], type: 'active' }),
      ]),
    );
  }

  function openReceiverInboxEvent() {
    if (!receiverResult?.webhook_id) {
      pushToast(t('integrationsWebhookTester.webhookTesterModule.noInboxEventConfirmation'), 'warn');
      return;
    }
    const inboxPath = `/integrations/intake?inbox_id=${encodeURIComponent(receiverResult.webhook_id)}`;
    drawer.open({
      title: fill(t('integrationsWebhookTester.webhookTesterModule.inboxEvent'), { value: String(receiverEventReference(receiverResult.webhook_id, t)) }),
      size: 'md',
      body: <ReceiverInboxEventDrawerBody result={receiverResult} />,
      footer: (
        <div style={{ display: 'flex', gap: '8px', width: '100%' }}>
          <Button
            label={t('integrationsWebhookTester.webhookTesterModule.openIntakeModule')}
            iconName="inbox"
            kind="ghost"
            onClick={() => go(inboxPath)}
          />
          <div style={{ flex: 1 }} />
          {hasReceiverShipmentReadback(receiverResult) ? (
            <Button
              label={t('integrationsWebhookTester.webhookTesterModule.openShipmentDrawer')}
              iconName="package"
              kind="primary"
              onClick={openReceiverShipmentContext}
            />
          ) : null}
        </div>
      ),
    });
  }

  function openReceiverShipmentContext() {
    if (!hasReceiverShipmentReadback(receiverResult)) {
      pushToast(t('integrationsWebhookTester.webhookTesterModule.noSuccessfulShipmentConfirmation'), 'warn');
      return;
    }
    openShipmentContextDrawer(drawer, receiverResult.shipment_id, {
      fallbackShipment: receiverResult.tracking_number
        ? { tracking_number: receiverResult.tracking_number }
        : null,
    });
  }

  async function executeReceiverPost(options: { replayLastToken?: boolean } = {}) {
    if (receiverRunning) return;
    setReceiverFailure(null);
    let parsedPayload: unknown = {};
    const idempotencyForSubmit = receiverIdempotencyKey.trim() || createReceiverIdempotencyKey();
    if (!isReceiverIdempotencyKeyValid(idempotencyForSubmit)) {
      const message = t('intakeScreens.webhookTest.errors.repeatKeyNotUuid');
      setRepeatKeyOpen(true);
      setReceiverFailure({
        message,
        idempotency_key: idempotencyForSubmit || t('intakeScreens.webhookTest.notSent'),
        occurred_at: new Date().toISOString(),
      });
      pushToast(message, 'warn');
      return;
    }
    const payloadForSubmit = renderWebhookSamplePayloadTemplate(
      payload,
      buildWebhookSampleTemplateContext(idempotencyForSubmit),
    );
    try {
      parsedPayload = JSON.parse(payloadForSubmit);
      if (payloadForSubmit !== payload) {
        setPayload(payloadForSubmit);
      }
    } catch (err) {
      const message = fill(t('integrationsWebhookTester.webhookTesterModule.invalidJson'), { message: String((err as Error).message) });
      setReceiverFailure({
        message,
        idempotency_key: idempotencyForSubmit || t('intakeScreens.webhookTest.notSent'),
        occurred_at: new Date().toISOString(),
      });
      pushToast(message, 'danger');
      return;
    }
    const token = options.replayLastToken ? receiverReplayToken?.trim() ?? '' : receiverToken.trim();
    if (!token) {
      const message = options.replayLastToken
        ? t('intakeScreens.webhookTest.errors.repeatTokenGone')
        : t('intakeScreens.webhookTest.errors.tokenRequired');
      setReceiverFailure({
        message,
        idempotency_key: receiverIdempotencyKey.trim() || t('intakeScreens.webhookTest.notSent'),
        occurred_at: new Date().toISOString(),
      });
      pushToast(message, 'warn');
      return;
    }
    if (liveBackendUnavailable) {
      const message = t('integrationsWebhookTester.webhookTesterModule.receiverRequestBlockedHosted');
      setReceiverFailure({
        message,
        idempotency_key: receiverIdempotencyKey.trim() || t('intakeScreens.webhookTest.notSent'),
        occurred_at: new Date().toISOString(),
      });
      pushToast(message, 'danger');
      return;
    }
    setReceiverRunning(true);
    setReceiverResult(null);
    setReceiverFailure(null);
    setReceiverReplayToken(token);
    let authRejectionReadbackAbort: AbortController | null = null;
    try {
      const receiverPostPromise = api.runWebhookReceiverTest({
        auth_token: token,
        payload: parsedPayload,
        idempotency_key: idempotencyForSubmit,
        signature: receiverSignature.trim() || undefined,
      }).then((result) => guardReceiverShipmentReadback(result, t('integrationsWebhookTester.webhookTesterModule.missingShipmentConfirmation')));
      receiverPostPromise.catch(() => undefined);
      authRejectionReadbackAbort = new AbortController();
      const authRejectionReadbackPromise = waitForReceiverAuthRejectionReadback(
        idempotencyForSubmit,
        authRejectionReadbackAbort.signal,
      ).catch(() => null);
      const guardedResult = await Promise.race([
        receiverPostPromise,
        authRejectionReadbackPromise.then((result) => result ?? receiverPostPromise),
      ]);
      authRejectionReadbackAbort.abort();
      setReceiverResult(guardedResult);
      await refreshReceiverInboxCaches();
      const [message, tone] = receiverPostToast(guardedResult, t);
      pushToast(message, tone);
    } catch (err) {
      const message = (err as Error)?.message || t('integrationsWebhookTester.webhookTesterModule.receiverRequestFailed2');
      setReceiverFailure({
        message,
        idempotency_key: receiverIdempotencyKey.trim() || t('intakeScreens.webhookTest.notSent'),
        occurred_at: new Date().toISOString(),
      });
      pushToast(fill(t('integrationsWebhookTester.webhookTesterModule.receiverRequestFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
    } finally {
      authRejectionReadbackAbort?.abort();
      if (!options.replayLastToken) {
        clearExternalIntakeSourceToken('webhook-tester');
        setReceiverToken('');
      }
      setReceiverRunning(false);
    }
  }

  async function executeRun(isReplay: boolean) {
    if (running) return;
    if (isReplay && linkedInboxId && !canWriteWebhooks) {
      pushToast(t('integrationsWebhookTester.webhookTesterModule.replayRequiresWebhookUpdate'), 'danger');
      return;
    }
    if ((!isReplay || !linkedInboxId) && !canRunPluginDiagnostics) {
      pushToast(t('integrationsWebhookTester.webhookTesterModule.pluginCheckRequiresIntegration'), 'danger');
      return;
    }
    let parsedPayload: unknown = {};
    try {
      parsedPayload = JSON.parse(payload);
    } catch (err) {
      pushToast(fill(t('integrationsWebhookTester.webhookTesterModule.invalidInput'), { message: String((err as Error).message) }), 'danger');
      return;
    }
    if (!activePlugin) {
      pushToast(t('integrationsWebhookTester.webhookTesterModule.pickAPluginFirst'), 'warn');
      return;
    }
    if (liveBackendUnavailable) {
      pushToast(t('integrationsWebhookTester.webhookTesterModule.runBlockedLiveIntake'), 'danger');
      return;
    }
    setRunning(true);
    setTrace([]);
    setLastDuration(null);
    try {
      // CLAIM-INTEGRATIONS-WORKFLOWS-WIRING (Phase C5): if the tester is
      // deep-linked to a real `inbox_id`, Replay fires the canonical
      // webhook_inbox_replay_v1 RPC. Seed mode keeps the local diagnostic
      // plugin trace for ad-hoc payload testing without readiness proof.
      if (isReplay && linkedInboxId) {
        // Wave 8 RE-AUDIT (INTEGRATIONS.md P0 #1): canonical Phase B6 RPC
        // contract key is `webhook_inbox_id` (migration 202604280219). Send
        // canonical key directly; the api facade adapter still translates
        // `inbox_id` defensively.
        const replayResult = await replayInbox.mutateAsync({ webhook_inbox_id: linkedInboxId, reason: 'operator_replay' });
        setTrace([]);
        setLastDuration(null);
        setReplayCount((n) => n + 1);
        setLinkedReplayResult(replayResult);
        await refreshReceiverInboxCaches();
        const toast = formatWebhookReplayToast(
          'Replay',
          replayResult,
          fill(t('consoleFinal.webhookReplay.inboxEventReference'), { id: linkedInboxId }),
          t,
        );
        pushToast(toast.message, toast.tone);
        return;
      }
      const res = (await api.runPluginTest(activePlugin.id, parsedPayload)) as unknown as TraceResult;
      setTrace(res.steps ?? []);
      setLastDuration(res.duration_ms ?? 0);
      if (isReplay) {
        setReplayCount((n) => n + 1);
        pushToast(fill(t('integrationsWebhookTester.webhookTesterModule.replayMs'), { value: String(replayCount + 1), duration_ms: String(res.duration_ms) }), 'good');
      } else {
        setReplayCount(0);
        pushToast(fill(t('integrationsWebhookTester.webhookTesterModule.pluginCheckCompletedMs'), { duration_ms: String(res.duration_ms) }), 'good');
      }
    } catch (err) {
      pushToast(fill(t('integrationsWebhookTester.webhookTesterModule.pluginCheckFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
    } finally {
      setRunning(false);
    }
  }

  // Phase C5: when forcedStatus is changed and the tester is linked to a real
  // inbox row, persist the override via webhook_inbox_force_status_v1 so the
  // next worker pulse honours it. Cycle E P1 #7 closure: target_status
  // resolves through canonical `webhook_forced_status.metadata.target_status`
  // (no inline ternary on HTTP code). Missing canonical row fails loud
  // (toast + abort) so seed gaps are visible.
  async function persistForceStatus(next: ForcedStatus) {
    setForcedStatus(next);
    if (next === 'auto') return;
    if (!linkedInboxId) {
      if (seedDiagnosticsEnabled) {
        pushToast(fill(t('integrationsWebhookTester.webhookTesterModule.outcomeSet'), { next: String(next) }), 'info');
      } else {
        pushToast(t('integrationsWebhookTester.webhookTesterModule.changingOutcomeRequiresA'), 'danger');
      }
      return;
    }
    try {
      const canonicalRow = lookupRow('webhook_forced_status', String(next)) as
        | { metadata?: { target_status?: string } }
        | null;
      const status = canonicalRow?.metadata?.target_status;
      if (!status) {
        pushToast(t('integrationsWebhookTester.webhookTesterModule.outcomeOptionIsMissing'), 'danger');
        return;
      }
      // Wave 8 RE-AUDIT (INTEGRATIONS.md P0 #2): canonical Phase B6 RPC
      // contract keys are `webhook_inbox_id` + `target_status` (migration
      // 202604280220). Send canonical keys directly.
      await forceInboxStatus.mutateAsync({
        webhook_inbox_id: linkedInboxId,
        target_status: status,
        reason: `operator_force_${next}`,
      });
      pushToast(
        seedDiagnosticsEnabled
          ? fill(t('integrationsWebhookTester.webhookTesterModule.outcomeSet'), { next: String(next) })
          : fill(t('integrationsWebhookTester.webhookTesterModule.outcomeChangeRequested'), { next: String(next) }),
        'info',
      );
    } catch (err) {
      pushToast(fill(t('integrationsWebhookTester.webhookTesterModule.outcomeChangeFailed'), { value: String((err as Error)?.message ?? '') }), 'danger');
    }
  }

  function loadSample() {
    if (!samplePayload) {
      pushToast(t('integrationsWebhookTester.webhookTesterModule.webhookSamplePayloadLookup'), 'danger');
      return;
    }
    clearWebhookExecutionEvidence();
    setPayload(
      renderWebhookSamplePayloadTemplate(
        samplePayload,
        buildWebhookSampleTemplateContext(receiverIdempotencyKey),
      ),
    );
    pushToast(t('integrationsWebhookTester.webhookTesterModule.samplePayloadLoaded'), 'info');
  }

  function refreshReceiverIdempotencyKey() {
    const previous = receiverIdempotencyKey;
    const next = createReceiverIdempotencyKey();
    setReceiverIdempotencyKey(next);
    clearReceiverPostEvidence();
    if (samplePayload) {
      setPayload((current) =>
        isRenderedWebhookSamplePayload(current, samplePayload, previous)
          ? renderWebhookSamplePayloadTemplate(samplePayload, buildWebhookSampleTemplateContext(next))
          : current,
      );
    }
  }

  if (!canAccessTester) {
    return (
      <div className="page">
        <PageHeader
          eyebrow={t('integrationsWebhookTester.webhookTesterModule.externalIntake')}
          titlePlain={t('routes.titles./integrations/webhook-tester')}
        />
        <StateView
          kind="denied"
          capability={CAP.INTEGRATION_PLUGINS_READ}
          hint={t('integrationsWebhookTester.webhookTesterModule.youDoNotHave')}
        />
      </div>
    );
  }

  if (pluginsQuery.isLoading) {
    return (
      <div className="page">
        <PageHeader
          eyebrow={t('integrationsWebhookTester.webhookTesterModule.externalIntake')}
          titlePlain={t('routes.titles./integrations/webhook-tester')}
        />
        <StateView kind="loading" />
      </div>
    );
  }

  if (pluginsQuery.error) {
    const pluginPermissionDenied = isPermissionDeniedError(pluginsQuery.error);
    return (
      <div className="page">
        <PageHeader
          eyebrow={t('integrationsWebhookTester.webhookTesterModule.externalIntake')}
          titlePlain={t('routes.titles./integrations/webhook-tester')}
        />
        <StateView
          kind={pluginPermissionDenied ? 'denied' : 'error'}
          capability={pluginPermissionDenied ? CAP.INTEGRATION_PLUGINS_READ : undefined}
          title={pluginPermissionDenied ? t('integrationsWebhookTester.webhookTesterModule.webhookPluginAccessRequired') : t('integrationsWebhookTester.webhookTesterModule.webhookPluginsUnavailable')}
          hint={
            pluginPermissionDenied
              ? t('integrationsWebhookTester.webhookTesterModule.youDoNotHave2')
              : (pluginsQuery.error as Error).message
          }
        />
      </div>
    );
  }

  if (!plugins.length) {
    return (
      <div className="page">
        <PageHeader
          eyebrow={t('integrationsWebhookTester.webhookTesterModule.externalIntake')}
          titlePlain={t('routes.titles./integrations/webhook-tester')}
        />
        <StateView
          kind="empty"
          title={t('integrationsWebhookTester.webhookTesterModule.noWebhookTestPlugins')}
          hint={t('integrationsWebhookTester.webhookTesterModule.addAnIntegrationPlugin')}
        />
      </div>
    );
  }

  const hasRun = trace.length > 0 || lastDuration != null;
  const hasLinkedReplayReadback = Boolean(linkedReplayResult);
  const replayLabel = linkedInboxId ? t('intakeScreens.webhookTest.replayInbox') : t('intakeScreens.webhookTest.replayPluginCheck');
  const replayButtonLabel = replayCount ? `${replayLabel} (${fmtNumber(replayCount)})` : replayLabel;
  const repeatKeyInvalid = receiverIdempotencyKey.trim() !== '' && !isReceiverIdempotencyKeyValid(receiverIdempotencyKey);
  const forceStatusDisabled =
    !hasRun || !canWriteWebhooks || liveBackendUnavailable || (!seedDiagnosticsEnabled && !linkedInboxId);
  const forceStatusHint = !canWriteWebhooks
    ? t('integrationsWebhookTester.webhookTesterModule.requiresWebhookUpdatePermission')
    : liveBackendUnavailable
      ? t('integrationsWebhookTester.webhookTesterModule.configureHostedIntakeBefore')
      : !seedDiagnosticsEnabled && !linkedInboxId
        ? t('integrationsWebhookTester.webhookTesterModule.openFromAnInbox')
        : null;
  const replayCapability = linkedInboxId ? CAP.WEBHOOKS_WRITE : CAP.INTEGRATION_PLUGINS_TEST;
  const replayDenied = linkedInboxId ? !canWriteWebhooks : !canRunPluginDiagnostics;
  // Status tone resolution — canonical-first, HTTP-class second.
  //   1. When the response status equals a canonical `webhook_forced_status`
  //      value (200/400/422/500/503), tone resolves through the lookup row.
  //   2. Otherwise (status 0 = "no run yet", or any non-canonical HTTP code),
  //      fall back to HTTP status-class derivation (1xx/2xx/3xx → good,
  //      4xx → warn, 5xx → danger, 0 → neutral). No hardcoded value-to-tone
  //      ternary on canonical values.
  const statusTone: ChipKind = (() => {
    const code = responseEnvelope.status;
    if (code === 0) return 'neutral';
    const canonical = lookupRow('webhook_forced_status', String(code));
    if (canonical) return (canonical.tone as ChipKind | undefined) ?? 'neutral';
    if (code >= 500) return 'danger';
    if (code >= 400) return 'warn';
    return 'good';
  })();

  const showingLinkedReplay = !hasRun && hasLinkedReplayReadback;
  const pluginChip = hasRun ? (
                    <Chip
                      label={responseEnvelope.ok ? t('integrationsWebhookTester.webhookTesterModule.completed') : t('integrationsWebhookTester.webhookTesterModule.needsAttention')}
                      kind={statusTone}
                      size="xs"
                    />
  ) : showingLinkedReplay ? (
    <Chip
      label={linkedReplayOutcomeLabel(linkedReplayResult, t)}
      kind={webhookReplayWasPreserved(linkedReplayResult) ? 'warn' : 'good'}
      size="xs"
    />
  ) : null;
  const receiverChip = receiverResult ? (
    <Chip
      label={receiverOutcomeValue(receiverResult, t) ?? t('integrationsWebhookTester.webhookTesterModule.pendingConfirmation')}
      kind={receiverOutcomeTone(receiverResult)}
      size="xs"
    />
  ) : receiverFailure ? (
    <Chip label={t('integrationsWebhookTester.webhookTesterModule.receiverFailed')} kind="danger" size="xs" />
  ) : null;

  async function copyAsCurl() {
    // Only placeholders stand in for the token and signature, so the copied text never holds a secret.
    try {
      await navigator.clipboard.writeText(buildCurlCommand(buildRequestEnvelope(activePlugin, payload)));
      pushToast(t('intakeScreens.webhookTest.curlCopied'), 'good');
    } catch {
      pushToast(t('intakeScreens.webhookTest.curlNotCopied'), 'warn');
    }
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow={t('integrationsWebhookTester.webhookTesterModule.externalIntake')}
        titlePlain={t('routes.titles./integrations/webhook-tester')}
        actions={[
          <Button
            key="curl"
            label={t('intakeScreens.webhookTest.copyAsCurl')}
            iconName="copy"
            kind="ghost"
            onClick={() => void copyAsCurl()}
          />,
          <Button
            key="inbound"
            label={t('intakeScreens.webhookTest.openInbound')}
            iconName="inbox"
            kind="ghost"
            capability={CAP.WEBHOOKS_READ}
            onClick={() => go('/integrations/intake')}
          />,
        ]}
      />
      <ExternalIntakeWorkspaceToolbar activePath="/integrations/webhook-tester" />
      {liveBackendUnavailable ? (
        <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
          <StateView
            kind="error"
            title={t('integrationsWebhookTester.webhookTesterModule.liveIntakeSetupRequired')}
            hint={t('integrationsWebhookTester.webhookTesterModule.liveWebhookTestingIs')}
          />
        </div>
      ) : null}
      <div
        style={{
          flex: 1,
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))',
          alignContent: 'start',
          minHeight: 0,
          overflow: 'auto',
        }}
      >
        {/* The test: what to send */}
        <section
          aria-label={t('intakeScreens.webhookTest.setup')}
          style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}
        >
          <IntakeTabs<TestMode>
            idPrefix="webhook-test"
            label={t('intakeScreens.webhookTest.waysToTest')}
            tabs={[
              { id: 'plugin', label: t('intakeScreens.webhookTest.checkPlugin') },
              { id: 'receiver', label: t('intakeScreens.webhookTest.sendRealTest') },
            ]}
            active={mode}
            onSelect={setMode}
          />
          <div
            id="webhook-test-panel"
            role="tabpanel"
            aria-labelledby={`webhook-test-tab-${mode}`}
            style={{ padding: '16px', display: 'grid', gap: '12px', minWidth: 0 }}
          >
            {(requestedPluginId || requestedSourceId) ? (
              <div
                className="card"
                data-testid="webhook-tester-catalog-handoff"
                style={{ background: 'var(--paper-2)', display: 'grid', gap: '6px' }}
              >
                <div className="dt-toolbar" style={{ margin: 0 }}>
                  <span className="eyebrow">{t('integrationsWebhookTester.webhookTesterModule.catalogHandoff')}</span>
                  <Chip
                    label={
                      requestedPluginMissing
                        ? fill(t('integrationsWebhookTester.webhookTesterModule.pluginUnavailable'), { requestedPluginId: String(requestedPluginId) })
                        : activePlugin
                          ? fill(t('integrationsWebhookTester.webhookTesterModule.plugin2'), { name: String(activePlugin.name) })
                          : fill(t('integrationsWebhookTester.webhookTesterModule.plugin3'), { value: requestedPluginId ?? t('intakeScreens.webhookTest.pending') })
                    }
                    size="xs"
                    kind={requestedPluginMissing ? 'danger' : activePlugin ? 'good' : 'warn'}
                  />
                  {requestedSourceId ? (
                    <Chip
                      label={fill(t('integrationsWebhookTester.webhookTesterModule.source'), { value: String(requestedSourceLabel ?? requestedSourceId) })}
                      size="xs"
                      kind={requestedSource ? 'good' : 'warn'}
                    />
                  ) : null}
                </div>
                {requestedPluginMissing ? (
                  <p className="state__hint" style={{ margin: 0 }}>
                    {t('integrationsWebhookTester.webhookTesterModule.theSelectedCatalogPlugin')}
                  </p>
                ) : null}
              </div>
            ) : null}
            {linkedInboxId ? (
              <div
                className="card"
                data-testid="webhook-tester-linked-inbox-context"
                aria-label={t('integrationsWebhookTester.webhookTesterModule.linkedInboxRemediationContext')}
                style={{ background: 'var(--paper-2)', display: 'grid', gap: '8px' }}
              >
                <div className="dt-toolbar" style={{ margin: 0 }}>
                  <span className="eyebrow">{t('integrationsWebhookTester.webhookTesterModule.linkedInboxRemediation')}</span>
                  <Chip
                    label={
                      linkedInboxQuery.isLoading
                        ? t('integrationsWebhookTester.webhookTesterModule.loadingConfirmation')
                        : linkedInboxContext
                          ? humanizeReceiverOutcome(linkedInboxContext.processing_status, t) ?? t('intakeScreens.webhookTest.pending')
                          : t('integrationsWebhookTester.webhookTesterModule.notVisible')
                    }
                    size="xs"
                    kind={
                      linkedInboxQuery.isLoading
                        ? 'neutral'
                        : linkedInboxContext
                          ? receiverOutcomeTone({
                            webhook_processing_status: linkedInboxContext.processing_status,
                          } as ReceiverResult)
                          : 'danger'
                    }
                  />
                  <Chip label={linkedInboxSourceLabel} size="xs" kind={linkedInboxContext ? 'info' : 'warn'} />
                </div>
                <div className="kvgrid">
                  <div className="kvgrid__row">
                    <span className="kvgrid__key mono">{t('integrationsWebhookTester.webhookTesterModule.event')}</span>
                    <span className="kvgrid__val" style={{ overflowWrap: 'anywhere' }}><bdi className="mono">{linkedInboxId}</bdi></span>
                  </div>
                  <div className="kvgrid__row">
                    <span className="kvgrid__key mono">{t('integrationsWebhookTester.webhookTesterModule.mapping')}</span>
                    <span className="kvgrid__val mono">
                      {linkedInboxMappingLabel ?? t('integrationsWebhookTester.webhookTesterModule.pendingConfirmation')}
                      {linkedInboxContext?.mapping_target ? (
                        <span style={{ color: 'var(--ink-3)' }}> - {linkedInboxContext.mapping_target}</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="kvgrid__row">
                    <span className="kvgrid__key mono">{t('integrationsWebhookTester.webhookTesterModule.replay')}</span>
                    <span className="kvgrid__val mono">
                      {linkedInboxContext?.replay_count != null ? tCount('integrationsWebhookTester.webhookTesterModule.attempts', Number(linkedInboxContext.replay_count)) : t('integrationsWebhookTester.webhookTesterModule.pendingConfirmation')}
                    </span>
                  </div>
                  <div className="kvgrid__row">
                    <span className="kvgrid__key mono">{t('integrationsWebhookTester.webhookTesterModule.lastError')}</span>
                    <span className="kvgrid__val mono">
                      {linkedInboxContext?.error_message ? <bdi>{redactSensitiveText(linkedInboxContext.error_message)}</bdi> : t('intakeScreens.webhookTest.none')}
                    </span>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                  {linkedInboxContext?.mapping_config_id ? (
                    <Button
                      label={t('integrationsWebhookTester.webhookTesterModule.openMappingRemediation')}
                      iconName="edit"
                      kind="ghost"
                      capability={CAP.MAPPINGS_READ}
                      onClick={() => {
                        go(
                          `/integrations/mapping?focus=${encodeURIComponent(linkedInboxContext.mapping_config_id!)}&inbox_id=${encodeURIComponent(linkedInboxId)}`,
                        );
                      }}
                    />
                  ) : null}
                  <Button
                    label={t('integrationsWebhookTester.webhookTesterModule.openLinkedInboxEvent')}
                    iconName="eye"
                    kind="ghost"
                    capability={CAP.WEBHOOKS_READ}
                    onClick={() => go(`/integrations/intake?inbox_id=${encodeURIComponent(linkedInboxId)}`)}
                  />
                </div>
              </div>
            ) : null}
            {mode === 'plugin' ? (
              <label className="field" htmlFor="webhook-tester-plugin">
                <span className="field__label">{t('integrationsWebhookTester.webhookTesterModule.plugin')}</span>
                <select
                  id="webhook-tester-plugin"
                  className="field"
                  value={selectedPlugin}
                  onChange={(e) => {
                    clearWebhookExecutionEvidence();
                    setSelectedPlugin(e.target.value);
                  }}
                >
                  {requestedPluginMissing ? (
                    <option value="">{t('integrationsWebhookTester.webhookTesterModule.catalogPluginUnavailable')}</option>
                  ) : null}
                  {plugins.map((p) => (
                    <option key={p.id} value={p.id}>
                      {`${p.name} · ${p.version}`}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <p className="state__hint" style={{ margin: 0 }}>
                {t('integrationsWebhookTester.webhookTesterModule.sendsThisTestData')}
              </p>
            )}
            <div style={{ display: 'grid', gap: '6px', minWidth: 0 }}>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
                <label className="field__label" htmlFor="webhook-tester-payload">{t('integrationsWebhookTester.webhookTesterModule.samplePayload')}</label>
                <Button label={t('integrationsWebhookTester.webhookTesterModule.loadSample')} iconName="copy" kind="ghost" size="sm" onClick={loadSample} />
              </div>
              <textarea
                id="webhook-tester-payload"
                rows={12}
                dir="ltr"
                spellCheck={false}
                className="wf-code-block wf-code-block--editable"
                style={{ width: '100%', margin: 0, fontFamily: 'var(--font-mono)', fontSize: '11.5px' }}
                value={payload}
                onChange={(e) => {
                  clearWebhookExecutionEvidence();
                  setPayload(e.target.value);
                }}
              />
            </div>
            {mode === 'plugin' ? (
              <>
                <label className="field" htmlFor="webhook-tester-force-status">
                  <span className="field__label">
                    {seedDiagnosticsEnabled ? t('integrationsWebhookTester.webhookTesterModule.setExpectedOutcome') : t('integrationsWebhookTester.webhookTesterModule.setInboxOutcome')}
                  </span>
                  <select
                    id="webhook-tester-force-status"
                    className="field"
                    value={forcedStatus}
                    onChange={(e) => void persistForceStatus(e.target.value as ForcedStatus)}
                    disabled={forceStatusDisabled}
                  >
                    {forcedStatusOptions.map((s) => (
                      <option key={s.value} value={s.value}>
                        {s.value === 'auto' ? t('intakeScreens.webhookTest.anyAnswer') : s.label ?? s.value}
                      </option>
                    ))}
                  </select>
                  {forceStatusHint ? <span className="field__hint">{forceStatusHint}</span> : null}
                </label>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <Button
                    label={running ? t('integrationsWebhookTester.webhookTesterModule.running') : t('integrationsWebhookTester.webhookTesterModule.runPluginCheck')}
                    iconName="play"
                    kind="primary"
                    capability={CAP.INTEGRATION_PLUGINS_TEST}
                    onClick={() => void executeRun(false)}
                    disabled={running || !activePlugin || liveBackendUnavailable}
                  />
                  <Button
                    label={replayButtonLabel}
                    iconName="refresh"
                    kind="ghost"
                    capability={replayCapability}
                    onClick={() => void executeRun(true)}
                    disabled={running || !activePlugin || !hasRun || liveBackendUnavailable || replayDenied}
                  />
                </div>
              </>
            ) : (
              <>
                <label className="field" htmlFor="webhook-receiver-token">
                  <span className="field__label">{t('integrationsWebhookTester.webhookTesterModule.sourceToken')}</span>
                  <input
                    id="webhook-receiver-token"
                    type="password"
                    autoComplete="off"
                    value={receiverToken}
                    onChange={(event) => {
                      clearReceiverPostEvidence();
                      clearExternalIntakeSourceToken('webhook-tester');
                      setReceiverToken(event.target.value);
                    }}
                    placeholder={t('integrationsWebhookTester.webhookTesterModule.pasteSourceTokenReturned')}
                  />
                  {!receiverTokenReady ? (
                    <span className="field__hint">{t('integrationsWebhookTester.webhookTesterModule.rotateOrCreateA')}</span>
                  ) : null}
                </label>
                <details open={repeatKeyOpen} onToggle={(event) => setRepeatKeyOpen(event.currentTarget.open)}>
                  <summary style={{ cursor: 'pointer', padding: '4px 0' }}>{t('intakeScreens.webhookTest.repeatKeyAndSignature')}</summary>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', gap: '8px', padding: '8px 0' }}>
                    <label className="field" htmlFor="webhook-receiver-idempotency">
                      <span className="field__label">{t('integrationsWebhookTester.webhookTesterModule.idempotencyKey')}</span>
                      <input
                        id="webhook-receiver-idempotency"
                        value={receiverIdempotencyKey}
                        aria-invalid={repeatKeyInvalid || undefined}
                        onChange={(event) => {
                          clearReceiverPostEvidence();
                          setReceiverIdempotencyKey(event.target.value);
                        }}
                      />
                      {repeatKeyInvalid ? (
                        <span className="field__hint">{t('integrationsWebhookTester.webhookTesterModule.useAUuidIdempotency')}</span>
                      ) : null}
                    </label>
                    <label className="field" htmlFor="webhook-receiver-signature">
                      <span className="field__label">{t('integrationsWebhookTester.webhookTesterModule.hmacSignature')}</span>
                      <input
                        id="webhook-receiver-signature"
                        value={receiverSignature}
                        onChange={(event) => {
                          clearReceiverPostEvidence();
                          setReceiverSignature(event.target.value);
                        }}
                        placeholder={t('integrationsWebhookTester.webhookTesterModule.optionalXSignature')}
                      />
                    </label>
                  </div>
                  <Button
                    label={t('integrationsWebhookTester.webhookTesterModule.newIdempotencyKey')}
                    iconName="refresh"
                    kind="ghost"
                    size="sm"
                    onClick={refreshReceiverIdempotencyKey}
                    disabled={receiverRunning}
                  />
                </details>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <Button
                    label={receiverRunning ? t('integrationsWebhookTester.webhookTesterModule.sending') : t('integrationsWebhookTester.webhookTesterModule.sendReceiverRequest')}
                    iconName="send"
                    kind="primary"
                    capability={CAP.WEBHOOKS_WRITE}
                    onClick={() => void executeReceiverPost()}
                    disabled={receiverRunning || liveBackendUnavailable || !receiverTokenReady}
                    title={!receiverTokenReady ? t('integrationsWebhookTester.webhookTesterModule.pasteASourceToken') : undefined}
                  />
                  <Button
                    label={t('integrationsWebhookTester.webhookTesterModule.replayReceiverPost')}
                    iconName="rotate-cw"
                    kind="ghost"
                    capability={CAP.WEBHOOKS_WRITE}
                    onClick={() => void executeReceiverPost({ replayLastToken: true })}
                    disabled={receiverRunning || liveBackendUnavailable || !receiverReplayToken}
                    title={
                      receiverReplayToken
                        ? t('integrationsWebhookTester.webhookTesterModule.replayTheLastReceiver')
                        : t('integrationsWebhookTester.webhookTesterModule.sendAReceiverPost')
                    }
                  />
                </div>
              </>
            )}
          </div>
        </section>

        {/* The answer: what came back */}
        <section
          aria-label={t('intakeScreens.webhookTest.result')}
          data-testid="webhook-test-result"
          style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }}
        >
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
            <h2 className="eyebrow" style={{ margin: 0 }}>{t('intakeScreens.webhookTest.result')}</h2>
            {mode === 'plugin' ? pluginChip : receiverChip}
            {mode === 'plugin' && lastDuration != null ? (
              <span className="mono" style={{ fontSize: '11px', color: 'var(--ink-3)', marginInlineStart: 'auto' }}>
                {t('integrationsWebhookTester.webhookTesterModule.lastRun')}{' '}
                {fill(t('integrationsWebhookTester.webhookTesterModule.ms'), { lastDuration: String(lastDuration) })}{' '}
                {tCount('integrationsWebhookTester.webhookTesterModule.stepCount', trace.length)}
              </span>
            ) : null}
          </div>
          {mode === 'receiver' ? (
            receiverRunning ? (
              <div
                className="state state--info"
                role="status"
                aria-label={t('integrationsWebhookTester.webhookTesterModule.receiverRequestProgress')}
                style={{ flex: 'none', padding: '10px 12px', borderRadius: '8px' }}
              >
                <div className="state__title">{t('integrationsWebhookTester.webhookTesterModule.receiverRequestInProgress')}</div>
                <div className="state__hint">
                  {fill(t('integrationsWebhookTester.webhookTesterModule.waitingForWebhookReceiver'), { value: String(receiverIdempotencyKey.trim() || '-') })}
                </div>
              </div>
            ) : receiverResult ? (
              <ReceiverEvidence
                result={receiverResult}
                shipmentPending={receiverPendingMaterialization || receiverReadbackRefreshing}
                onOpenInboxEvent={openReceiverInboxEvent}
                onOpenShipment={openReceiverShipmentContext}
              />
            ) : receiverFailure ? (
              <ReceiverFailureDetails failure={receiverFailure} />
            ) : (
              <StateView
                kind="empty"
                title={t('integrationsWebhookTester.webhookTesterModule.noResponseYet')}
                hint={t('integrationsWebhookTester.webhookTesterModule.runATestTo')}
              />
            )
          ) : (
            <>
              {showingLinkedReplay ? (
                <div>
                  <h4 className="eyebrow">{t('integrationsWebhookTester.webhookTesterModule.linkedInboxReplayConfirmation')}</h4>
                  <div className="kvgrid" aria-label={t('integrationsWebhookTester.webhookTesterModule.linkedInboxReplayConfirmation')}>
                    <div className="kvgrid__row">
                      <span className="kvgrid__key mono">{t('integrationsWebhookTester.webhookTesterModule.event')}</span>
                      <span className="kvgrid__val mono">
                        {String(linkedReplayResult?.webhook_inbox_id ?? linkedInboxId ?? t('intakeScreens.webhookTest.pending'))}
                      </span>
                    </div>
                    <div className="kvgrid__row">
                      <span className="kvgrid__key mono">{t('integrationsWebhookTester.webhookTesterModule.outcome')}</span>
                      <span className="kvgrid__val mono">{linkedReplayOutcomeLabel(linkedReplayResult, t)}</span>
                    </div>
                    <div className="kvgrid__row">
                      <span className="kvgrid__key mono">{t('integrationsWebhookTester.webhookTesterModule.priorStatus')}</span>
                      <span className="kvgrid__val mono">
                        {humanizeReceiverOutcome(linkedReplayResult?.prior_status ?? linkedReplayResult?.preserved_status, t) ?? '-'}
                      </span>
                    </div>
                    <div className="kvgrid__row">
                      <span className="kvgrid__key mono">{t('integrationsWebhookTester.webhookTesterModule.confirmation')}</span>
                      <span className="kvgrid__val mono">{t('integrationsWebhookTester.webhookTesterModule.inboxAndDirectoryUpdated')}</span>
                    </div>
                  </div>
                  <div className="state__hint" style={{ marginTop: '8px' }}>
                    {t('integrationsWebhookTester.webhookTesterModule.linkedInboxReplayUses')}
                  </div>
                </div>
              ) : null}
              {trace.length > 0 ? (
                <div className="timeline" style={{ padding: '8px 0' }}>
                  {trace.map((s, i) => (
                    <div
                      key={i}
                      className={`timeline__row ${s.ok ? '' : 'is-failed'}`}
                    >
                      <span className="timeline__node" />
                      <span className="timeline__time mono">{fill(t('integrationsWebhookTester.webhookTesterModule.ms2'), { ms: String(s.ms) })}</span>
                      <div className="timeline__body">
                        <div className="timeline__action">{formatTraceStepLabel(s.name, t)}</div>
                        <div className="timeline__detail mono">
                          {s.ok ? t('integrationsWebhookTester.webhookTesterModule.completed') : t('integrationsWebhookTester.webhookTesterModule.needsAttention')}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              ) : !hasRun && !showingLinkedReplay ? (
                <StateView
                  kind="empty"
                  title={t('integrationsWebhookTester.webhookTesterModule.noRunYet')}
                  hint={t('integrationsWebhookTester.webhookTesterModule.runAPluginCheck')}
                />
              ) : null}
              {hasRun ? (
                <div>
                  <p className="state__hint" style={{ margin: 0 }}>
                    {t('integrationsWebhookTester.webhookTesterModule.pluginChecksValidateThe')}
                  </p>
                  {forcedStatus !== 'auto' ? (
                    <p className="state__hint" style={{ margin: '4px 0 0' }}>
                      {seedDiagnosticsEnabled
                        ? t('integrationsWebhookTester.webhookTesterModule.showingTheSelectedTest')
                        : t('integrationsWebhookTester.webhookTesterModule.inboxOutcomeChangeRequested')}
                    </p>
                  ) : null}
                  <p className="state__hint" style={{ margin: '4px 0 0' }}>
                    {t('integrationsWebhookTester.webhookTesterModule.sensitiveResponseHeadersAnd')}
                  </p>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>
      {drawer.node}
    </div>
  );
}
