// traces.tsx — Insights · Distributed traces (canonical ui_get_trace_v1).
//
// REAUDIT INSIGHTS §D3 closure: the surface now consumes the canonical
// `public.ui_get_trace_v1(uuid)` envelope directly:
//
//   { correlation_id,
//     observability_events[],   // unified decision_log + api_call_log read
//     domain_events[],          // engine-first ledger entries
//     workflow_runs[] }         // workflow_runs whose triggered_by_request_id matches
//
// The legacy `{ spans: [...] }` shape is retired — there is no FE-side
// derivation any more. The timeline view treats each `observability_events`
// row as a timeline marker (op = `event_type`, dur = `metadata.duration_ms`,
// start = relative offset from the first event_time). `domain_events` and
// `workflow_runs` are tabs beside the timeline (`_trace-view.tsx`).
//
// With no reference in the URL the page lists recent activity, problems first,
// from the domain events and the decision log (`_recent-activity.ts`).
//
// J pass behavior preserved:
//   • URL deep-link: `?cor=<correlation_id>` is read on mount and on URL
//     change. Typing a new id + Enter pushes the param so the trace is
//     bookmarkable / shareable.
//   • Copy reference, Copy link and Open in new tab toolbar buttons.
//   • Row click opens a Drawer with the recorded details.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Chip } from '@/components/Chip';
import { Button } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { StateView } from '@/components/StateView';
import { useTrace } from '@/lib/queries';
import { useCapability } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { pushToast } from '@/components/toastStore';
import { useInsightsSearch, useUpdateSearch } from './_hooks';
import { useRecentActivity } from './_recent-activity';
import { RecentActivityList } from './_recent-activity-list';
import { buildTimeline } from './_trace-timeline';
import { TraceView } from './_trace-view';

// The list and the activity sit side by side, and stack when there is no room.
const PANES_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'flex-start',
  gap: '16px',
  flex: 1,
  minHeight: 0,
  overflow: 'auto',
  padding: '16px',
};
const LIST_PANE_STYLE: CSSProperties = { flex: '1 1 260px', minWidth: 0 };
const MAIN_PANE_STYLE: CSSProperties = { flex: '3 1 460px', minWidth: 0 };

export function TracesModule() {
  // AGENTS.md §7 (CAPABILITY-GATED UI for reads): page-level fail-closed gate.
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const { t, tCount, fmtNumber } = useI18n();
  const search = useInsightsSearch();
  const updateSearch = useUpdateSearch();

  // W54-D — `cor_9821` was a hardcoded sample correlation_id default. The
  // module now starts with an empty correlation id and renders a StateView
  // empty-state until the operator pastes a real correlation id (via the
  // search input or `?cor=` URL query). AGENTS.md §2 (ZERO HARDCODING).
  const initialId = search.cor ?? '';
  const [draftId, setDraftId] = useState<string>(initialId);
  const [activeId, setActiveId] = useState<string>(initialId);

  // Follow the URL: another ?cor=, or back to the page without one.
  useEffect(() => {
    setActiveId(search.cor ?? '');
    setDraftId(search.cor ?? '');
  }, [search.cor]);

  const recent = useRecentActivity(canRead);
  const {
    data: trace,
    isLoading,
    isError,
    refetch,
  } = useTrace(canRead ? activeId : undefined);
  const mainRef = useRef<HTMLElement>(null);

  const eventCount = trace?.observability_events.length ?? 0;
  const domainCount = trace?.domain_events.length ?? 0;
  const workflowCount = trace?.workflow_runs.length ?? 0;
  const totalMs = useMemo(() => buildTimeline(trace?.observability_events ?? []).totalMs, [trace]);

  const onSelectRecent = (reference: string) => {
    setActiveId(reference);
    setDraftId(reference);
    updateSearch({ cor: reference });
  };

  // On a phone the activity opens under the list, so take the reader to it.
  const previousId = useRef(activeId);
  useEffect(() => {
    if (activeId && activeId !== previousId.current) mainRef.current?.focus();
    previousId.current = activeId;
  }, [activeId]);

  const onFetch = () => {
    const next = draftId.trim();
    if (!next) return;
    setActiveId(next);
    updateSearch({ cor: next });
  };

  const copy = useCallback(
    async (text: string, done: string) => {
      try {
        await navigator.clipboard.writeText(text);
        pushToast(done, 'good');
      } catch {
        pushToast(t('insightsTraces.tracesModule.clipboardBlocked'), 'warn');
      }
    },
    [t],
  );
  const sharePath = () => `${window.location.pathname}?cor=${encodeURIComponent(activeId)}`;
  const onCopyReference = () =>
    void copy(activeId, fill(t('insightsTraces.tracesModule.copiedActiveid'), { activeId }));
  const onCopyLink = () =>
    void copy(`${window.location.origin}${sharePath()}`, t('insightsTraces.view.linkCopied'));
  const onOpenNewTab = () => window.open(sharePath(), '_blank', 'noopener,noreferrer');

  const headerPills = useMemo<ReactNode[]>(() => {
    const list: ReactNode[] = [
      <Chip
        key="src"
        label={t('insightsTraces.tracesModule.activityHistory')}
        kind="neutral"
        size="xs"
        className="mono"
      />,
    ];
    if (totalMs > 0) {
      list.push(
        <Chip
          key="total"
          label={fill(t('insightsTraces.tracesModule.totalMs'), { ms: fmtNumber(totalMs) })}
          kind="info"
          size="xs"
          className="mono"
        />,
      );
    }
    if (eventCount > 0) {
      list.push(
        <Chip
          key="evcount"
          label={fill(tCount('insightsTraces.tracesModule.eventCounts', eventCount), {
            domain: tCount('insightsTraces.tracesModule.domainEventCount', domainCount),
            workflows: tCount('insightsTraces.tracesModule.workflowCount', workflowCount),
          })}
          kind="neutral"
          size="xs"
          className="mono"
        />,
      );
    }
    return list;
  }, [totalMs, fmtNumber, eventCount, domainCount, workflowCount, t, tCount]);

  const noResults = eventCount === 0 && domainCount === 0 && workflowCount === 0;

  if (!canRead) {
    return (
      <div className="page" data-testid="insights-traces-page">
        <PageHeader
          moduleKey="traces"
          eyebrow={t('insightsTraces.tracesModule.insights')}
          titleAccent={t('insightsTraces.tracesModule.activity')}
          titlePlain={t('insightsTraces.tracesModule.titlePlain')}
        />
        <StateView
          kind="denied"
          capability={CAP.OBSERVABILITY_READ}
          hint={t('insightsTraces.tracesModule.youNeedActivityHistory')}
        />
      </div>
    );
  }

  return (
    <div className="page" data-testid="insights-traces-page">
      <PageHeader
        moduleKey="traces"
        eyebrow={t('insightsTraces.tracesModule.insights')}
        titleAccent={t('insightsTraces.tracesModule.activity')}
        titlePlain={t('insightsTraces.tracesModule.titlePlain')}
        pills={headerPills}
        actions={[]}
      />

      <div className="view-bar">
        <div className="view-bar__group" style={{ flex: 1 }}>
          <div className="search-input">
            <span aria-hidden>
              <Icon name="search" size={12} />
            </span>
            <input
              type="text"
              placeholder={t('insightsTraces.tracesModule.activityReference')}
              value={draftId}
              onChange={(e) => setDraftId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onFetch();
              }}
              aria-label={t('insightsTraces.tracesModule.activityReference')}
            />
          </div>
        </div>
        <div className="view-bar__spacer" />
        <div className="view-bar__group">
          {activeId ? (
            <>
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={onCopyReference}
                title={t('insightsTraces.tracesModule.copyActivityReference')}
              >
                {t('insightsTraces.tracesModule.copyReference')}
              </button>
              <button type="button" className="btn btn--sm btn--ghost" onClick={onCopyLink}>
                {t('insightsTraces.view.copyLink')}
              </button>
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={onOpenNewTab}
                title={t('insightsTraces.tracesModule.openThisActivityIn')}
              >
                {t('insightsTraces.tracesModule.openInNewTab')}
              </button>
            </>
          ) : null}
          <Button label={t('insightsTraces.tracesModule.findActivity')} iconName="play" kind="primary" onClick={onFetch} />
        </div>
      </div>

      <div style={PANES_STYLE}>
        <section style={LIST_PANE_STYLE} aria-label={t('insightsTraces.recent.title')}>
          <RecentActivityList recent={recent} activeId={activeId} onSelect={onSelectRecent} />
        </section>
        {activeId ? (
          <section
            ref={mainRef}
            tabIndex={-1}
            style={MAIN_PANE_STYLE}
            aria-label={t('insightsTraces.view.selected')}
          >
            {isError ? (
              <StateView
                kind="error"
                title={t('insightsTraces.tracesModule.activityHistoryUnavailable')}
                hint={fill(t('insightsTraces.tracesModule.couldNotLoadActivity'), { activeId })}
                onRetry={() => void refetch()}
              />
            ) : isLoading || !trace ? (
              <StateView
                kind="loading"
                hint={fill(t('insightsTraces.tracesModule.fetchingActivityForActiveid'), {
                  activeId,
                })}
              />
            ) : noResults ? (
              <StateView
                kind="empty"
                title={t('insightsTraces.tracesModule.noEventsFound')}
                hint={fill(t('insightsTraces.tracesModule.noActivityFoundFor'), { activeId })}
              />
            ) : (
              <TraceView key={activeId} trace={trace} />
            )}
          </section>
        ) : null}
      </div>
    </div>
  );
}
