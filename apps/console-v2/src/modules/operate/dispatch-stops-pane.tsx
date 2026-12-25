// dispatch-stops-pane.tsx — the selected run: who has it, load check and departure, scan bar, and its stops.
import type { ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import type { ChipKind } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { stopKindLabel } from '@/lib/decision-labels';
import { fill, HOUR_MINUTE, useI18n } from '@/lib/i18n';
import { routeStopResultTone, type DispatchRunView, type DispatchStopView } from './dispatch-model';
import { RunProgress } from './dispatch-runs-pane';
import { StopActionButton, StopActionsMenu, type DispatchStopAction } from './dispatch-stop-actions';

/** The step the stop is waiting for: load it before departure, close it after. */
export function nextStopAction(view: DispatchStopView, departed: boolean, actions: DispatchStopAction[]) {
  if (view.result) return undefined;
  if (departed) return actions.find((action) => action.key === 'close');
  return view.loaded ? undefined : actions.find((action) => action.key === 'scan');
}

/** Result of a closed stop, else where its load scan stands. Omitted for a plain "not scanned". */
export function StopStatusChip({ view, always = false }: { view: DispatchStopView; always?: boolean }) {
  const { t } = useI18n();
  if (view.result) {
    return (
      <Chip
        size="xs"
        kind={routeStopResultTone(view.result)}
        label={t(`dispatch.stops.result.${view.result}`)}
      />
    );
  }
  if (!always && view.loadScan.tone === 'neutral') return null;
  return <Chip size="xs" kind={view.loadScan.tone} label={view.loadScan.label} />;
}

export function RunHeader({
  view,
  gate,
  selectedCount,
  moveDisabledReason,
  movePending,
  movePanelOpen,
  assignPending,
  onAssignDriver,
  onMoveStops,
  onClearSelection,
  capacityButton,
}: {
  view: DispatchRunView;
  gate: { label: string; hint: string; tone: ChipKind };
  selectedCount: number;
  moveDisabledReason: string | undefined;
  movePending: boolean;
  movePanelOpen: boolean;
  assignPending: boolean;
  onAssignDriver: () => void;
  onMoveStops: () => void;
  onClearSelection: () => void;
  capacityButton: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="pane__header dispatch-run-head">
      <div className="dispatch-run-head__text">
        <div className="dispatch-run-head__title">
          <strong title={view.owner}>{view.owner}</strong>
          <bdi className="mono">{view.label}</bdi>
          <Chip size="xs" kind={view.statusTone} label={view.statusLabel} />
          <Chip size="xs" kind={gate.tone} label={gate.label} />
        </div>
        <div className="dispatch-run-head__hint" data-testid="departure-gate-hint" role="status">
          {gate.hint}
        </div>
      </div>
      <div className="dispatch-run-head__actions">
        {selectedCount > 0 ? (
          <Button
            kind="ghost"
            size="sm"
            iconName="close"
            label={t('dispatch.stops.clearSelection')}
            onClick={onClearSelection}
          />
        ) : null}
        <Button
          label={
            selectedCount > 0
              ? fill(t('dispatch.stops.reassignCount'), { n: selectedCount })
              : t('dispatch.stops.reassignIdle')
          }
          iconName="shuffle"
          kind={selectedCount > 0 ? undefined : 'ghost'}
          size="sm"
          capability={CAP.ROUTES_WRITE}
          disabled={selectedCount === 0 || movePending || Boolean(moveDisabledReason)}
          title={selectedCount === 0 ? t('dispatch.toast.selectStops') : moveDisabledReason}
          ariaExpanded={movePanelOpen}
          onClick={onMoveStops}
        />
        <Button
          label={t('dispatch.runs.assignDriver')}
          iconName="user"
          kind="ghost"
          size="sm"
          capability={CAP.ROUTES_WRITE}
          disabled={assignPending || Boolean(view.disabledReason)}
          title={view.disabledReason}
          onClick={onAssignDriver}
        />
        {capacityButton}
      </div>
    </div>
  );
}

export function RunLoadBar({
  view,
  scanner,
  checkLoadButton,
  confirmDepartureButton,
  pausedReason,
}: {
  view: DispatchRunView;
  scanner: ReactNode;
  checkLoadButton: ReactNode;
  confirmDepartureButton: ReactNode;
  pausedReason: ReactNode;
}) {
  return (
    <div className="dispatch-load-bar">
      {scanner}
      {view.progress ? <RunProgress progress={view.progress} /> : null}
      {checkLoadButton}
      {confirmDepartureButton}
      {pausedReason}
    </div>
  );
}

export function StopsTable({
  views,
  departed,
  selected,
  actionsFor,
  pausedReasonId,
  onToggle,
  onOpenShipment,
}: {
  views: DispatchStopView[];
  departed: boolean;
  selected: Set<string>;
  actionsFor: (view: DispatchStopView) => DispatchStopAction[];
  pausedReasonId?: string;
  onToggle: (stopId: string) => void;
  onOpenShipment: (view: DispatchStopView) => void;
}) {
  const { t, fmtCurrency, fmtTime, fmtTimeRange } = useI18n();
  return (
    <div className="dt dispatch-stops">
      <table className="dt__table">
        <thead>
          <tr>
            <th>
              <span className="sr-only">{t('dispatch.stops.colSelect')}</span>
            </th>
            <th className="cell-num">#</th>
            <th>{t('dispatch.stops.colShipment')}</th>
            <th>{t('dispatch.stops.colRecipient')}</th>
            <th>{t('dispatch.stops.colKind')}</th>
            <th>{t('dispatch.stops.colWindow')}</th>
            <th className="cell-num">{t('dispatch.stops.colCod')}</th>
            <th>{t('dispatch.stops.colLoadScan')}</th>
            <th>
              <span className="sr-only">{t('dispatch.stops.colMore')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {views.map((view) => {
            const { stop } = view;
            const checked = selected.has(stop.id);
            const actions = actionsFor(view);
            const next = nextStopAction(view, departed, actions);
            return (
              <tr
                key={stop.id}
                className={`dnd-stop${checked ? ' is-selected' : ''}`}
                draggable
                title={t('dispatch.stops.dragHint')}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/x-stop-id', stop.id);
                  event.dataTransfer.setData(
                    'text/plain',
                    `${stop.shipment_id} stop #${stop.sequence_order}`,
                  );
                }}
              >
                <td className="dt-checkbox">
                  <input
                    type="checkbox"
                    aria-label={fill(t('dispatch.stops.selectStop'), { seq: stop.sequence_order })}
                    checked={checked}
                    onChange={() => onToggle(stop.id)}
                  />
                </td>
                <td className="cell-num mono">{String(stop.sequence_order)}</td>
                <td className="mono cell-id">
                  <Button
                    className="dispatch-stops__shipment"
                    label={<bdi>{view.shipmentLabel}</bdi>}
                    kind="ghost"
                    size="sm"
                    capability={CAP.SHIPMENTS_READ}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenShipment(view);
                    }}
                  />
                </td>
                <td className="dispatch-stops__recipient" title={view.recipient ?? undefined}>
                  {view.recipient ? <bdi>{view.recipient}</bdi> : '—'}
                </td>
                <td>
                  {view.deliveryOption ? (
                    <span
                      className="dispatch-stops__option"
                      title={view.deliveryOption.instruction ?? undefined}
                    >
                      <Chip size="xs" kind={view.deliveryOption.tone} label={view.deliveryOption.label} />
                      {view.deliveryOption.instruction ? (
                        <span className="state__hint">
                          <bdi>{view.deliveryOption.instruction}</bdi>
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    stopKindLabel(stop.stop_kind, t)
                  )}
                </td>
                <td className="mono">
                  <bdi style={{ whiteSpace: 'nowrap' }}>
                    {fmtTimeRange(stop.planned_window_start_at, stop.planned_window_end_at)}
                  </bdi>
                </td>
                <td className="cell-num mono">
                  {view.cod ? fmtCurrency(view.cod) : view.cod === 0 ? t('dispatch.stops.noCash') : '—'}
                </td>
                <td>
                  <span className="dispatch-stops__status">
                    <StopStatusChip view={view} always={!next} />
                    {next ? (
                      <StopActionButton action={next} size="sm" pausedReasonId={pausedReasonId} />
                    ) : null}
                  </span>
                </td>
                <td className="dispatch-stops__menu">
                  <StopActionsMenu
                    label={fill(t('dispatch.stops.moreActions'), { seq: stop.sequence_order })}
                    detail={
                      <>
                        {stopKindLabel(stop.stop_kind, t)}
                        {view.city ? ` · ${view.city}` : ''}
                        {' · '}
                        {view.loadScan.label}
                        {view.loadScan.scannedAt ? (
                          <>
                            {' '}
                            <bdi className="mono">{fmtTime(view.loadScan.scannedAt, HOUR_MINUTE)}</bdi>
                          </>
                        ) : null}
                      </>
                    }
                    actions={next ? actions.filter((action) => action.key !== next.key) : actions}
                    pausedReasonId={pausedReasonId}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Why there is no stop table: no run picked, stops hidden from this user, or an empty run. */
export function StopsEmpty({ hasRun, restrictedCount }: { hasRun: boolean; restrictedCount: number | null }) {
  const { t, tCount } = useI18n();
  if (!hasRun) return <StateView kind="empty" hint={t('dispatch.stops.selectRun')} />;
  return (
    <p className="dispatch-empty state__hint">
      {restrictedCount != null
        ? tCount('dispatch.stops.restricted', restrictedCount)
        : t('dispatch.stops.empty')}
    </p>
  );
}
