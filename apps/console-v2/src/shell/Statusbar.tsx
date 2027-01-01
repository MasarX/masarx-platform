// Statusbar.tsx — 28px footer with eight semantic segments. Mirrors the demo's
// statusbar including a live decision_log heartbeat segment subscribed via
// api.streamEvidence(). Click handlers route to the relevant module or surface
// a placeholder toast (until drawers are wired by App).
import { useEffect, useMemo, useState } from 'react';
import { useRouter } from '@tanstack/react-router';
import { Icon } from '@/components/Icon';
import { englishT, fill, useI18n, type Translate } from '@/lib/i18n';
import { CAP } from '@/lib/capabilities';
import { isPublicComponent } from '@/lib/component-health';
import { useCapability, useIdentity } from '@/lib/identity';
import * as api from '@/lib/api';
import { decisionCategoryLabel, decisionScopeName } from '@/lib/decision-labels';
import type { Locale } from '@/lib/i18n-catalog';
import { useComponentHealthRegistry, useResourceList, useTasks } from '@/lib/queries';
import { useLiveStatus, type LiveState } from '@/lib/live-connection';
import type { DecisionLogEntry, ScopeType } from '@/types/domain';

/** Cap the rolling decision_log buffer; latest entry is what shows in the cell. */
const MAX_RECENT = 5;

const LIVE_TONE: Record<LiveState, string | undefined> = {
  syncing: 'warn',
  live: 'good',
  reconnecting: 'warn',
  offline: 'danger',
  polling: undefined,
  'not-configured': 'danger',
};
const HEALTH_ORDER: Record<string, number> = { unknown: 0, operational: 1, degraded: 2, down: 3 };

// SCHEMA-DRIFT NOTE (Wave 11 / W11-5 — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §6):
// `resolved_from` is NOT a direct column on `public.decision_log`. It is
// projected at the FE/seed seam from a join with
// `settings_resolution_log.winning_scope_type`. The base `DecisionLogEntry`
// drops it; consumers that render scope context use this extended shape.
type DecisionLogRecent = DecisionLogEntry & { resolved_from?: ScopeType };

interface StatusState {
  recent: DecisionLogRecent[];
  lastSync?: number;
}

const INITIAL_STATE: StatusState = {
  recent: [],
};

type CommandRegistryLike =
  | { commands?: Array<{ key?: string; label?: string }> }
  | Array<{ key?: string; label?: string }>
  | null
  | undefined;

interface ProviderHealthRow extends Record<string, unknown> {
  status?: string | null;
  latency_ms?: number | null;
  avg_latency_ms?: number | null;
  success_rate?: number | null;
  success_rate_24h?: number | null;
  metadata?: Record<string, unknown> | null;
}

interface WorkflowRunRow extends Record<string, unknown> {
  status?: string | null;
  workflow_status?: string | null;
  is_active?: boolean | null;
}

interface CommsAttemptRow extends Record<string, unknown> {
  status?: string | null;
}

interface StatusbarMetricInputs {
  providerHealthRows?: ProviderHealthRow[];
  workflowRunRows?: WorkflowRunRow[];
  commsAttemptRows?: CommsAttemptRow[];
  ndrTaskRows?: Record<string, unknown>[];
  atRiskTaskRows?: Record<string, unknown>[];
}

interface StatusbarMetricSummary {
  latencyMs: number | null;
  integrationOk: number;
  integrationTotal: number;
  queuedComms: number;
  activeWorkflowRuns: number;
  ndrTasks: number;
  atRiskTasks: number;
}

interface TelemetryDisplayInput {
  canRead: boolean;
  isLoading?: boolean;
  isError?: boolean;
  metrics: Pick<StatusbarMetricSummary, 'latencyMs' | 'integrationOk' | 'integrationTotal'>;
}

function titleCaseToken(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

const ENV_LABEL_ALIASES: Record<string, string> = {
  development: 'dev',
  dev: 'dev',
  test: 'dev',
  staging: 'stg',
  stage: 'stg',
  stg: 'stg',
  production: 'prod',
  prod: 'prod',
  ci: 'ci',
};

export function resolveConsoleEnvironmentLabel(
  env: {
    VITE_APP_ENV?: string;
    VITE_ENVIRONMENT?: string;
    MODE?: string;
  } = import.meta.env,
): string {
  const raw = (env.VITE_APP_ENV || env.VITE_ENVIRONMENT || env.MODE || '').trim().toLowerCase();
  if (!raw) return 'dev';
  return ENV_LABEL_ALIASES[raw] ?? raw;
}

function lookupLifecycle(category: string, value: string | null | undefined): string | null {
  if (!value) return null;
  const row = api.getLookups(category).find((entry) => entry.value === value);
  return typeof row?.metadata?.lifecycle === 'string' ? row.metadata.lifecycle : null;
}

function numericValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function providerLatency(row: ProviderHealthRow): number | null {
  return numericValue(row.latency_ms)
    ?? numericValue(row.avg_latency_ms)
    ?? numericValue(row.metadata?.latency_ms)
    ?? numericValue(row.metadata?.avg_latency_ms);
}

function providerIsHealthy(row: ProviderHealthRow): boolean {
  const lifecycle = lookupLifecycle('provider_health_status', row.status);
  if (lifecycle) return lifecycle === 'active' || lifecycle === 'healthy';
  const lookup = row.status
    ? api.getLookups('provider_health_status').find((entry) => entry.value === row.status)
    : null;
  return lookup?.tone === 'good';
}

function workflowRunIsActive(row: WorkflowRunRow): boolean {
  if (typeof row.is_active === 'boolean') return row.is_active;
  const status = row.status ?? row.workflow_status;
  const lifecycle = lookupLifecycle('workflow_run_status', status);
  return lifecycle === 'active' || lifecycle === 'pending' || lifecycle === 'running';
}

export function deriveStatusbarMetrics(input: StatusbarMetricInputs): StatusbarMetricSummary {
  const providerRows = input.providerHealthRows ?? [];
  const latencies = providerRows
    .map(providerLatency)
    .filter((value): value is number => value != null);
  const avgLatency = latencies.length > 0
    ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length)
    : null;
  return {
    latencyMs: avgLatency,
    integrationOk: providerRows.filter(providerIsHealthy).length,
    integrationTotal: providerRows.length,
    queuedComms: (input.commsAttemptRows ?? []).filter((row) => row.status?.toLowerCase() === 'queued').length,
    activeWorkflowRuns: (input.workflowRunRows ?? []).filter(workflowRunIsActive).length,
    ndrTasks: input.ndrTaskRows?.length ?? 0,
    atRiskTasks: input.atRiskTaskRows?.length ?? 0,
  };
}


/** States both telemetry segments share, or null when live metrics are available. */
function telemetryState(input: TelemetryDisplayInput, t: Translate): string | null {
  if (!input.canRead) return t('shell.status.telemetryState.restricted');
  if (input.isLoading) return t('shell.status.telemetryState.loading');
  if (input.isError) return t('shell.status.telemetryState.unavailable');
  return null;
}

export function formatProviderTelemetryLatency(input: TelemetryDisplayInput, t: Translate = englishT): string {
  const state = telemetryState(input, t);
  if (state) return state;
  if (input.metrics.integrationTotal === 0) return t('shell.status.telemetryState.notConfigured');
  return input.metrics.latencyMs != null
    ? fill(t('shell.status.latencyMs'), { n: input.metrics.latencyMs })
    : t('shell.status.telemetryState.noLatency');
}

export function formatProviderTelemetryHealth(input: TelemetryDisplayInput, t: Translate = englishT): string {
  const state = telemetryState(input, t);
  if (state) return state;
  if (input.metrics.integrationTotal === 0) return t('shell.status.noProviders');
  return fill(t('shell.status.healthOk'), { ok: input.metrics.integrationOk, total: input.metrics.integrationTotal });
}

/**
 * The decision category in the app language: the catalog label first. Command labels and the
 * humanized key are English, so other locales fall back to the generic "Decision" (#2465).
 */
export function formatDecisionCategory(
  category: string | null | undefined,
  commandRegistry: CommandRegistryLike = api.getCommandRegistry() as CommandRegistryLike,
  t: Translate = englishT,
  locale: Locale = 'en',
): string {
  const raw = String(category ?? '').trim();
  if (!raw) return t('shell.status.decision');
  const label = decisionCategoryLabel(raw, t);
  if (label) return label;
  if (locale !== 'en') return t('shell.status.decision');
  const commands = Array.isArray(commandRegistry)
    ? commandRegistry
    : Array.isArray(commandRegistry?.commands)
      ? commandRegistry.commands
      : [];
  const command = commands.find((entry) => entry.key === raw);
  if (command?.label?.trim()) return command.label.trim();
  return raw
    .split(/[._-]+/)
    .filter(Boolean)
    .map(titleCaseToken)
    .join(' ');
}

/** The latest decision as time · category · winning scope, all in the app language (#2465). */
export function DecisionEvidenceText({ entry }: { entry: DecisionLogRecent }) {
  const { t, locale, fmtTime } = useI18n();
  const scope = decisionScopeName(entry.resolved_from, t);
  return (
    <span className="status-evidence__text">
      <time dateTime={entry.timestamp}>
        <bdi>{fmtTime(entry.timestamp)}</bdi>
      </time>
      {' · '}
      <span className="ev-cat">
        {formatDecisionCategory(entry.decision_category, undefined, t, locale)}
      </span>
      {scope ? (
        <>
          {' · '}
          <span className="ev-scope">{fill(t('scopePill.title'), { scope })}</span>
        </>
      ) : null}
      {entry.settings_resolution_id ? (
        <>
          {' · '}
          <span className="ev-srlv">{t('shell.status.policyEvidence')}</span>
        </>
      ) : null}
    </span>
  );
}

export interface StatusbarProps {
  /** Open the scope palette (clicking the env segment). */
  onOpenScopePalette?: () => void;
  /** Open the keyboard shortcuts modal (clicking help / ?). */
  onOpenShortcuts?: () => void;
  /** Optional toast emitter (placeholder drawer fallback). */
  onToast?: (message: string, tone?: 'good' | 'warn' | 'danger' | 'info') => void;
  /** Optional drawer opener for the evidence trail expand action. */
  onOpenEvidenceTrail?: (recent: DecisionLogRecent[]) => void;
}

export function Statusbar({
  onOpenScopePalette,
  onOpenShortcuts,
  onToast,
  onOpenEvidenceTrail,
}: StatusbarProps) {
  const router = useRouter();
  const { t, tCount, fmtTime, fmtRelative } = useI18n();
  const { scope } = useIdentity();
  const canReadProviderHealth = useCapability(CAP.INTEGRATIONS_READ);
  const [state, setState] = useState<StatusState>(INITIAL_STATE);
  const [expanded, setExpanded] = useState(false);
  const providerHealth = useResourceList<ProviderHealthRow>(
    'provider_health_latest',
    { page_size: 50 },
    { retry: false, enabled: canReadProviderHealth },
  );
  const workflowRuns = useResourceList<WorkflowRunRow>('workflow_runs', { page_size: 50 }, { retry: false });
  const queuedComms = useResourceList<CommsAttemptRow>(
    'comms_attempts',
    { filter: { status: 'queued' }, page_size: 50 },
    { retry: false },
  );
  const ndrTasks = useTasks({ task_type: 'dispatch_exception_review' });
  const atRiskTasks = useTasks({ at_risk: true });
  const componentHealth = useComponentHealthRegistry();
  const canReadComponentHealth = componentHealth.access.read;
  const publicComponents = componentHealth.isSuccess ? componentHealth.data.components.filter(isPublicComponent) : [];

  // Subscribe to evidence stream; status counters below come from registry-backed reads.
  useEffect(() => {
    const unsubscribe = api.streamEvidence((entry: DecisionLogEntry) => {
      setState((prev) => {
        const next = [entry as DecisionLogRecent, ...prev.recent];
        if (next.length > MAX_RECENT) next.length = MAX_RECENT;
        return { ...prev, recent: next, lastSync: Date.now() };
      });
    });

    return () => {
      unsubscribe?.();
    };
  }, []);

  const latestQuerySync = Math.max(
    providerHealth.dataUpdatedAt,
    workflowRuns.dataUpdatedAt,
    queuedComms.dataUpdatedAt,
    ndrTasks.dataUpdatedAt,
    atRiskTasks.dataUpdatedAt,
    componentHealth.dataUpdatedAt,
  );

  const latestSync = Math.max(latestQuerySync, state.lastSync ?? 0);

  const metrics = useMemo(() => deriveStatusbarMetrics({
    providerHealthRows: providerHealth.data?.rows,
    workflowRunRows: workflowRuns.data?.rows,
    commsAttemptRows: queuedComms.data?.rows,
    ndrTaskRows: ndrTasks.data,
    atRiskTaskRows: atRiskTasks.data,
  }), [
    providerHealth.data?.rows,
    workflowRuns.data?.rows,
    queuedComms.data?.rows,
    ndrTasks.data,
    atRiskTasks.data,
  ]);

  const tenantShort = scope?.tenant?.label?.split(' ')[0] ?? t('shell.status.tenantFallback');
  const latest: DecisionLogRecent | undefined = state.recent[0];
  // A live page's connection hook is the one clock for "synced" (#405).
  const liveStatus = useLiveStatus();
  const lastSync = liveStatus?.syncedAt || latestSync;
  const syncedAgo = lastSync ? fmtRelative(lastSync) : null;

  const navigateTo = (path: string, search?: Record<string, string>) => {
    router.navigate({ to: path as never, ...(search ? { search: search as never } : {}) });
  };

  const handleRefresh = () => {
    void Promise.allSettled([
      ...(canReadProviderHealth ? [providerHealth.refetch()] : []),
      workflowRuns.refetch(),
      queuedComms.refetch(),
      ndrTasks.refetch(),
      atRiskTasks.refetch(),
      ...(canReadComponentHealth ? [componentHealth.refetch()] : []),
    ]).then(() => {
      setState((prev) => ({ ...prev, lastSync: Date.now() }));
      onToast?.(t('shell.status.refreshed'), 'good');
    });
  };

  const handleLink = () => {
    const latency = formatProviderTelemetryLatency(
      {
        canRead: canReadProviderHealth,
        isLoading: providerHealth.isLoading,
        isError: providerHealth.isError,
        metrics,
      },
      t,
    );
    const since = syncedAgo ?? t('shell.status.notReceived');
    onToast?.(fill(t('shell.status.telemetryToast'), { state: latency, since }), 'info');
  };

  const evidenceText = latest ? <DecisionEvidenceText entry={latest} /> : null;

  return (
    <footer
      className="statusbar"
      aria-label={t('shell.status.label')}
      data-expanded={expanded ? 'true' : 'false'}
      data-has-live={liveStatus ? 'true' : 'false'}
    >
      <div className="statusbar__summary" data-testid="statusbar-summary">
        <button
          className="status-seg status-seg--env"
          type="button"
          title={t('shell.status.envTitle')}
          onClick={onOpenScopePalette}
        >
          <span className="status-seg__dot" aria-hidden="true" data-tone="good" />
          <span className="status-seg__label mono" dir="ltr">
            <bdi>{resolveConsoleEnvironmentLabel()}</bdi>
          </span>
          <span className="status-seg__sep">·</span>
          <span className="status-seg__value">{tenantShort}</span>
        </button>

        {liveStatus ? (
          // aria-hidden: the page's LiveChip is the only connection live region.
          <span className="status-seg status-seg--live" aria-hidden="true" data-testid="statusbar-realtime">
            <span className="status-seg__dot" data-tone={LIVE_TONE[liveStatus.state]} />
            <span className="status-seg__value">
              {liveStatus.state === 'not-configured'
                ? t('live.state.not-configured')
                : t(`live.statusbar.${liveStatus.state}`)}
            </span>
          </span>
        ) : null}

        <button
          className="status-seg"
          type="button"
          data-testid="statusbar-exceptions"
          title={t('shell.status.exceptionsTitle')}
          onClick={() => navigateTo('/operate/exceptions', { sla: 'overdue' })}
        >
          <span className="status-seg__icon" aria-hidden="true">⚠</span>
          {/* Each count stays with its own label in either direction (#2599). */}
          <span className="status-seg__value">
            <bdi>{fill(t('shell.status.exceptionsNdr'), { n: metrics.ndrTasks })}</bdi>
            {' · '}
            <bdi>{fill(t('shell.status.exceptionsAtRisk'), { n: metrics.atRiskTasks })}</bdi>
          </span>
        </button>

        <button
          className="status-seg statusbar__toggle"
          type="button"
          data-testid="statusbar-toggle"
          aria-expanded={expanded}
          aria-controls="statusbar-details"
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="status-seg__value">
            {expanded ? t('shell.status.hideDetails') : t('shell.status.showDetails')}
          </span>
          <Icon name={expanded ? 'chevU' : 'chevD'} size={12} />
        </button>
      </div>

      <div id="statusbar-details" className="statusbar__details" data-testid="statusbar-details">
        <button
          className="status-seg statusbar__extra"
          type="button"
          title={t('shell.status.telemetryTitle')}
          onClick={handleLink}
        >
          <span className="status-seg__dot" aria-hidden="true" data-tone="good" />
          <span className="status-seg__label">{t('shell.status.telemetry')}</span>
          <span className="status-seg__value">
            {formatProviderTelemetryLatency(
              {
                canRead: canReadProviderHealth,
                isLoading: providerHealth.isLoading,
                isError: providerHealth.isError,
                metrics,
              },
              t,
            )}
          </span>
        </button>

        {canReadComponentHealth && publicComponents.length ? (() => {
          const status = publicComponents.reduce((worst, component) =>
            (HEALTH_ORDER[component.status ?? 'unknown'] ?? 0) > (HEALTH_ORDER[worst] ?? 0) ? (component.status ?? 'unknown') : worst,
          'unknown');
          const tone = status === 'down' ? 'danger' : status === 'degraded' ? 'warn' : status === 'operational' ? 'good' : undefined;
          return <button className="status-seg statusbar__extra" type="button" title={t('componentHealth.title')} onClick={() => navigateTo('/platform/component-health')}>
            <span className="status-seg__dot" aria-hidden="true" data-tone={tone} />
            <span className="status-seg__value">{t(`componentHealth.statuses.${status}`)}</span>
          </button>;
        })() : null}

        <button
          className="status-seg statusbar__extra"
          type="button"
          title={t('shell.status.healthTitle')}
          onClick={() => navigateTo('/integrations/health')}
        >
          <span className="status-seg__icon" aria-hidden="true">⚡</span>
          <span className="status-seg__value">
            {formatProviderTelemetryHealth(
              {
                canRead: canReadProviderHealth,
                isLoading: providerHealth.isLoading,
                isError: providerHealth.isError,
                metrics,
              },
              t,
            )}
          </span>
        </button>

        <button
          className="status-seg"
          type="button"
          title={t('shell.status.outboxTitle')}
          onClick={() => navigateTo('/integrations/intake')}
        >
          <span className="status-seg__icon" aria-hidden="true">↻</span>
          <span className="status-seg__value">
            {fill(t('shell.status.outbox'), { queued: metrics.queuedComms, synced: syncedAgo ?? '—' })}
          </span>
        </button>

        <button
          className="status-seg statusbar__extra"
          type="button"
          title={t('shell.status.runsTitle')}
          onClick={() => navigateTo('/workflows/runs')}
        >
          <span className="status-seg__icon" aria-hidden="true">▷</span>
          <span className="status-seg__value">{tCount('shell.status.runs', metrics.activeWorkflowRuns)}</span>
        </button>

        <span
          className="status-evidence statusbar__extra"
          role="button"
          tabIndex={0}
          title={t('shell.status.evidenceTitle')}
          onClick={() =>
            onOpenEvidenceTrail
              ? onOpenEvidenceTrail(state.recent)
              : onToast?.(t('evidence.expand', 'Expand decision trail'), 'info')
          }
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              (onOpenEvidenceTrail ?? (() => onToast?.(t('evidence.expand', 'Expand decision trail'), 'info')))(state.recent);
            }
          }}
        >
          <span className="status-evidence__dot" aria-hidden="true" />
          {evidenceText ?? <span className="status-evidence__text">{t('shell.status.awaiting')}</span>}
        </span>

        <button
          className="status-seg status-seg--fresh"
          type="button"
          title={t('shell.status.freshnessTitle')}
          onClick={handleRefresh}
        >
          <span className="status-seg__icon" aria-hidden="true">⟳</span>
          <span className="status-seg__value">{fill(t('shell.status.asOf'), { time: latestSync ? fmtTime(latestSync) : '—' })}</span>
        </button>

        <button
          className="status-seg status-seg--shortcuts"
          type="button"
          data-testid="statusbar-shortcuts"
          title={t('shell.status.shortcutsTitle')}
          onClick={onOpenShortcuts}
        >
          {/* Key names stay in typing order in RTL (#2599). */}
          <span className="status-seg__value">
            <bdi dir="ltr">⌘K</bdi>{' · '}<bdi>?</bdi>
          </span>
        </button>
      </div>
    </footer>
  );
}
