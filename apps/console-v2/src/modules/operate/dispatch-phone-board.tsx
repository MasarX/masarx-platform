// dispatch-phone-board.tsx — Dispatch at phone width (<= 720px, #466): the run list, then one run at a time
// with its stops, map, limits and history, and the run's next step fixed at the bottom.
// Lazy-loaded by dispatch.tsx so the desktop/tablet dispatch entry chunk stays within budget.

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import type { ChipKind } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { CAP } from '@/lib/capabilities';
import { stopKindLabel } from '@/lib/decision-labels';
import { fill, HOUR_MINUTE, useI18n } from '@/lib/i18n';
import type { DispatchPhonePane } from './dispatch';
import type { DispatchRunView, DispatchStopView } from './dispatch-model';
import { RunProgress } from './dispatch-runs-pane';
import { StopActionButton, type DispatchStopAction } from './dispatch-stop-actions';
import { nextStopAction, StopStatusChip } from './dispatch-stops-pane';

const RUN_TABS = ['stops', 'map', 'limits', 'history'] as const;
type RunTab = (typeof RUN_TABS)[number];
const TAB_LABELS = {
  stops: 'dispatch.phone.tabStops',
  map: 'dispatch.phone.tabMap',
  limits: 'dispatch.phone.tabLimits',
  history: 'dispatch.phone.tabHistory',
} as const satisfies Record<RunTab, string>;

export interface DispatchPhoneBoardProps {
  fieldId: string;
  pane: DispatchPhonePane;
  onPaneChange: (pane: DispatchPhonePane) => void;
  runView: DispatchRunView | undefined;
  stopViews: DispatchStopView[];
  /** The stop whose details and actions are open in the list. */
  openStopId: string | null;
  onOpenStop: (stopId: string | null) => void;
  selected: Set<string>;
  onToggleStop: (stopId: string) => void;
  onClearSelection: () => void;
  actionsFor: (view: DispatchStopView) => DispatchStopAction[];
  gate: { status: string; label: string; hint: string; tone: ChipKind };
  liveChip: ReactNode;
  /** Header, KPI strip and notices of the run list. */
  listHeader: ReactNode;
  notices: ReactNode;
  runList: ReactNode;
  scanner: ReactNode;
  stopsEmpty: ReactNode;
  map: (onSelect: (stopId: string) => void, selectedId: string | null) => ReactNode;
  limits: ReactNode;
  history: ReactNode;
  /** Set while the user is picking the run that takes the selected stops. */
  movePanel: ReactNode;
  onMoveSelected: () => void;
  moveDisabledReason: string | undefined;
  movePending: boolean;
  assignPending: boolean;
  onAssignDriver: () => void;
  capacityButton: ReactNode;
  checkLoadButton: ReactNode;
  confirmDepartureButton: ReactNode;
  pausedReason: ReactNode;
  pausedReasonId: string | undefined;
}

function PhoneStop({
  view,
  departed,
  open,
  selecting,
  checked,
  actions,
  pausedReasonId,
  onOpen,
  onToggle,
}: {
  view: DispatchStopView;
  departed: boolean;
  open: boolean;
  selecting: boolean;
  checked: boolean;
  actions: DispatchStopAction[];
  pausedReasonId: string | undefined;
  onOpen: () => void;
  onToggle: () => void;
}) {
  const { t, fmtCurrency, fmtTime, fmtTimeRange } = useI18n();
  const { stop } = view;
  const next = nextStopAction(view, departed, actions);
  const place = [view.city, view.shipmentLabel].filter(Boolean);
  const summary = (
    <>
      <span className="phone-stop__seq mono">{String(stop.sequence_order)}</span>
      <span className="phone-stop__text">
        <span className="phone-stop__name">
          <bdi>{view.recipient ?? view.shipmentLabel}</bdi>
        </span>
        {view.recipient ? (
          <span className="phone-stop__place">
            {place.map((part, index) => (
              <span key={part}>
                {index > 0 ? ' · ' : ''}
                <bdi>{part}</bdi>
              </span>
            ))}
          </span>
        ) : null}
        <span className="phone-stop__chips">
          <StopStatusChip view={view} always />
          {view.cod ? <bdi className="mono">{fmtCurrency(view.cod)}</bdi> : null}
        </span>
      </span>
      <bdi className="phone-stop__time mono">
        {stop.planned_window_start_at ? fmtTime(stop.planned_window_start_at, HOUR_MINUTE) : '—'}
      </bdi>
    </>
  );
  if (selecting) {
    return (
      <li className={`phone-stop${checked ? ' is-selected' : ''}`}>
        <label className="phone-stop__row">
          <input
            type="checkbox"
            aria-label={fill(t('dispatch.stops.selectStop'), { seq: stop.sequence_order })}
            checked={checked}
            onChange={onToggle}
          />
          {summary}
        </label>
      </li>
    );
  }
  return (
    <li className={`phone-stop${open ? ' is-open' : ''}`} data-stop-id={stop.id}>
      <button type="button" className="phone-stop__row" aria-expanded={open} onClick={onOpen}>
        {summary}
      </button>
      {open ? (
        <div className="phone-stop__card" data-testid="dispatch-phone-stop-card">
          <dl className="dispatch-facts">
            <div>
              <dt>{t('dispatch.stops.colShipment')}</dt>
              <dd>
                <bdi className="mono">{view.shipmentLabel}</bdi>
              </dd>
            </div>
            <div>
              <dt>{t('dispatch.stops.colKind')}</dt>
              <dd>
                {stopKindLabel(stop.stop_kind, t)}
                {view.deliveryOption ? (
                  <Chip size="xs" kind={view.deliveryOption.tone} label={view.deliveryOption.label} />
                ) : null}
                {view.deliveryOption?.instruction ? <bdi>{view.deliveryOption.instruction}</bdi> : null}
              </dd>
            </div>
            <div>
              <dt>{t('dispatch.stops.colWindow')}</dt>
              <dd>
                <bdi>{fmtTimeRange(stop.planned_window_start_at, stop.planned_window_end_at)}</bdi>
              </dd>
            </div>
            <div>
              <dt>{t('dispatch.stops.colCod')}</dt>
              <dd>
                {view.cod ? (
                  <bdi>{fmtCurrency(view.cod)}</bdi>
                ) : view.cod === 0 ? (
                  t('dispatch.stops.noCash')
                ) : (
                  '—'
                )}
              </dd>
            </div>
            {view.loadScan.scannedAt ? (
              <div>
                <dt>{view.loadScan.label}</dt>
                <dd>
                  <bdi>{fmtTime(view.loadScan.scannedAt, HOUR_MINUTE)}</bdi>
                </dd>
              </div>
            ) : null}
          </dl>
          <div className="phone-stop__actions">
            {(next ? [next, ...actions.filter((action) => action !== next)] : actions).map((action) => (
              <StopActionButton
                key={action.key}
                className={action === next ? 'btn--full' : undefined}
                kind={action === next ? 'primary' : undefined}
                action={action}
                pausedReasonId={
                  action.key === 'shipment' || action.key === 'evidence' ? undefined : pausedReasonId
                }
              />
            ))}
          </div>
        </div>
      ) : null}
    </li>
  );
}

export default function DispatchPhoneBoard({
  fieldId,
  pane,
  onPaneChange,
  runView,
  stopViews,
  openStopId,
  onOpenStop,
  selected,
  onToggleStop,
  onClearSelection,
  actionsFor,
  gate,
  liveChip,
  listHeader,
  notices,
  runList,
  scanner,
  stopsEmpty,
  map,
  limits,
  history,
  movePanel,
  onMoveSelected,
  moveDisabledReason,
  movePending,
  assignPending,
  onAssignDriver,
  capacityButton,
  checkLoadButton,
  confirmDepartureButton,
  pausedReason,
  pausedReasonId,
}: DispatchPhoneBoardProps) {
  const { dir, t, tCount, fmtNumber } = useI18n();
  const detail = pane !== 'runs' && runView != null;
  const tab: RunTab = pane === 'runs' ? 'stops' : pane;
  const [selecting, setSelecting] = useState(false);
  const stickyRef = useRef<HTMLDivElement | null>(null);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const tabRefs = useRef<Partial<Record<RunTab, HTMLButtonElement | null>>>({});

  // Sync --dispatch-tabs-h to the sticky run header so scroll-padding-top
  // clears both the topbar and the tabs (WCAG 2.4.11, #466).
  useEffect(() => {
    const root = document.documentElement;
    const sticky = stickyRef.current;
    if (!sticky) return undefined;
    const sync = () => {
      const height = Math.ceil(sticky.getBoundingClientRect().height);
      if (height > 0) root.style.setProperty('--dispatch-tabs-h', `${height}px`);
    };
    sync();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    observer?.observe(sticky);
    return () => {
      observer?.disconnect();
      root.style.removeProperty('--dispatch-tabs-h');
    };
  }, [detail]);

  // Opening a run moves focus to its name; going back returns it to that run in the list.
  const wasDetail = useRef(detail);
  useEffect(() => {
    if (wasDetail.current === detail) return;
    wasDetail.current = detail;
    if (detail) {
      window.scrollTo?.({ top: 0 });
      titleRef.current?.focus({ preventScroll: true });
    } else {
      setSelecting(false);
      boardRef.current?.querySelector<HTMLElement>('.run-row.is-active .run-row__select-btn')?.focus();
    }
  }, [detail]);

  // A stop opened from the map or a link starts in view.
  useEffect(() => {
    if (tab !== 'stops' || !openStopId) return;
    boardRef.current
      ?.querySelector(`[data-stop-id="${CSS.escape(openStopId)}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [openStopId, tab]);

  function handleTabKeyDown(current: RunTab, event: ReactKeyboardEvent<HTMLButtonElement>) {
    const index = RUN_TABS.indexOf(current);
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const backward = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    const nextIndex = {
      [forward]: (index + 1) % RUN_TABS.length,
      [backward]: (index - 1 + RUN_TABS.length) % RUN_TABS.length,
      Home: 0,
      End: RUN_TABS.length - 1,
    }[event.key];
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = RUN_TABS[nextIndex]!;
    onPaneChange(next);
    tabRefs.current[next]?.focus();
  }

  if (!detail) {
    return (
      <div className="dispatch-phone" data-testid="dispatch-phone-layout" ref={boardRef}>
        {listHeader}
        {notices}
        <section className="dispatch-pane" data-testid="dispatch-phone-panel-runs">
          {runList}
        </section>
      </div>
    );
  }

  const counts: Partial<Record<RunTab, number>> = { stops: runView.stopCount };
  const panels: Record<RunTab, ReactNode> = {
    stops: (
      <>
        <div className="dispatch-phone__scan">
          {scanner}
          {runView.progress ? <RunProgress progress={runView.progress} /> : null}
        </div>
        {stopViews.length === 0 ? (
          stopsEmpty
        ) : (
          <>
            <div className="dispatch-phone__select">
              {selecting ? (
                <span role="status">
                  {fill(t('dispatch.stops.selected'), { n: fmtNumber(selected.size) })}
                </span>
              ) : null}
              <Button
                kind="ghost"
                label={t(selecting ? 'dispatch.phone.done' : 'dispatch.phone.selectStops')}
                onClick={() => {
                  onClearSelection();
                  setSelecting((current) => !current);
                }}
              />
            </div>
            <ol className="phone-stops" data-testid="dispatch-phone-all-stops">
              {stopViews.map((view) => (
                <PhoneStop
                  key={view.stop.id}
                  view={view}
                  departed={runView.departed}
                  open={view.stop.id === openStopId}
                  selecting={selecting}
                  checked={selected.has(view.stop.id)}
                  actions={actionsFor(view)}
                  pausedReasonId={pausedReasonId}
                  onOpen={() => onOpenStop(view.stop.id === openStopId ? null : view.stop.id)}
                  onToggle={() => onToggleStop(view.stop.id)}
                />
              ))}
            </ol>
          </>
        )}
      </>
    ),
    map:
      tab === 'map'
        ? map((stopId) => {
            setSelecting(false);
            onOpenStop(stopId);
            onPaneChange('stops');
          }, openStopId)
        : null,
    limits: (
      <>
        {limits}
        {capacityButton ? <div className="dispatch-side__section">{capacityButton}</div> : null}
      </>
    ),
    history,
  };

  return (
    <div className="dispatch-phone dispatch-phone--run" data-testid="dispatch-phone-layout" ref={boardRef}>
      <div className="dispatch-phone__sticky" ref={stickyRef}>
        <div className="dispatch-phone__head">
          <button
            type="button"
            className="icon-btn dispatch-phone__back"
            aria-label={t('dispatch.phone.back')}
            title={t('dispatch.phone.back')}
            onClick={() => onPaneChange('runs')}
          >
            <Icon name="chevL" size={18} />
          </button>
          <div className="dispatch-phone__title">
            <h1 ref={titleRef} tabIndex={-1}>
              {runView.owner}
            </h1>
            <span className="mono">
              <bdi>{runView.label}</bdi>
              {' · '}
              <bdi>{runView.vehicle}</bdi>
            </span>
          </div>
          <div className="dispatch-phone__state">
            <Chip size="xs" kind={runView.statusTone} label={runView.statusLabel} />
            {liveChip}
          </div>
        </div>
        <div className="dispatch-phone__tabs" role="tablist" aria-label={t('dispatch.phone.sections')}>
          {RUN_TABS.map((key) => (
            <button
              key={key}
              ref={(node) => {
                tabRefs.current[key] = node;
              }}
              type="button"
              role="tab"
              id={`${fieldId}-tab-${key}`}
              className="dispatch-phone__tab"
              aria-selected={tab === key}
              aria-controls={`${fieldId}-panel-${key}`}
              tabIndex={tab === key ? 0 : -1}
              data-testid={`dispatch-phone-tab-${key}`}
              onClick={() => onPaneChange(key)}
              onKeyDown={(event) => handleTabKeyDown(key, event)}
            >
              {t(TAB_LABELS[key])}
              {counts[key] != null ? <span className="mono">{fmtNumber(counts[key])}</span> : null}
            </button>
          ))}
        </div>
      </div>
      {notices}
      {RUN_TABS.map((key) => (
        <section
          key={key}
          className="dispatch-pane"
          role="tabpanel"
          id={`${fieldId}-panel-${key}`}
          aria-labelledby={`${fieldId}-tab-${key}`}
          hidden={tab !== key}
          data-testid={`dispatch-phone-panel-${key}`}
        >
          {panels[key]}
        </section>
      ))}
      <div className={`dispatch-phone__bar${movePanel ? ' has-panel' : ''}`} data-testid="dispatch-phone-bar">
        {movePanel ??
          (selected.size > 0 ? (
            <>
              {moveDisabledReason ? <p className="dispatch-phone__gate">{moveDisabledReason}</p> : null}
              <Button
                className="btn--full"
                kind="primary"
                iconName="shuffle"
                label={tCount('dispatch.stops.moveSelected', selected.size)}
                capability={CAP.ROUTES_WRITE}
                disabled={movePending || Boolean(moveDisabledReason)}
                pausedReasonId={pausedReasonId}
                onClick={onMoveSelected}
              />
            </>
          ) : (
            <>
              <div className="dispatch-phone__gate">
                <Chip size="xs" kind={gate.tone} label={gate.label} />
                <span data-testid="departure-gate-hint" role="status">
                  {gate.hint}
                </span>
              </div>
              <Button
                label={t('dispatch.runs.assignDriver')}
                iconName="user"
                capability={CAP.ROUTES_WRITE}
                disabled={assignPending || Boolean(runView.disabledReason)}
                title={runView.disabledReason}
                pausedReasonId={pausedReasonId}
                onClick={onAssignDriver}
              />
              {gate.status === 'confirmed'
                ? null
                : gate.status === 'clear'
                  ? confirmDepartureButton
                  : checkLoadButton}
            </>
          ))}
        {pausedReason}
      </div>
    </div>
  );
}
