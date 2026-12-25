// dispatch-run-side.tsx — what surrounds the stop list of a run: limits, assignment, driver requests, rules and history.
import { useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { LadderViz } from '@/components/LadderViz';
import { ScopePill } from '@/components/ScopePill';
import { StateView } from '@/components/StateView';
import type { RouteRunAssignmentResponseParams } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { assignmentLabel, policyScopeLabel } from '@/lib/decision-labels';
import { useStopHandoverRequests } from '@/lib/driver-requests-queries';
import { fill, fillNodes, HOUR_MINUTE, NUMERIC_DATE_TIME, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import type { SettingsResolution } from '@/types/domain';
import {
  routeAssignmentResponseActionLabel,
  routeAssignmentResponseActions,
  shipmentShortLabel,
  statusTone,
  type DispatchRunView,
  type RouteAssignmentResponseAction,
  type RouteRunAssignmentEventRow,
  type RouteRunAssignmentRow,
  type RouteStopReassignEventRow,
} from './dispatch-model';

function LimitRow({
  label,
  value,
  limit,
  over,
  children,
}: {
  label: string;
  value: number;
  limit: number;
  over: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`limit-row${over ? ' is-risk' : ''}`}>
      <span className="limit-row__label">{label}</span>
      <span className="limit-row__bar" aria-hidden="true">
        <span style={{ inlineSize: `${limit > 0 ? Math.min(100, (value / limit) * 100) : 0}%` }} />
      </span>
      <span className="limit-row__value mono">{children}</span>
    </div>
  );
}

/** Stops and cash on the run against the limits the server resolved. */
export function RunLimits({
  view,
  stopLimit,
  cashLimit,
  cashLimitLoading,
  cashLimitScope,
  currency,
}: {
  view: DispatchRunView;
  stopLimit: number | null;
  cashLimit: number | null;
  cashLimitLoading: boolean;
  cashLimitScope: string | undefined;
  currency: string | null;
}) {
  const { t, fmtCurrency, fmtNumber } = useI18n();
  const stopsOver = stopLimit != null && view.stopCount > stopLimit;
  const cashOver = cashLimit != null && view.codTotal > cashLimit;
  return (
    <section className="dispatch-side__section" data-testid="dispatch-limits">
      <h3 className="dispatch-side__title">{t('dispatch.insight.limits')}</h3>
      {stopLimit != null ? (
        <LimitRow
          label={t('dispatch.insight.stops')}
          value={view.stopCount}
          limit={stopLimit}
          over={stopsOver}
        >
          <bdi>{`${fmtNumber(view.stopCount)}/${fmtNumber(stopLimit)}`}</bdi>
        </LimitRow>
      ) : (
        <div className="limit-row">
          <span className="limit-row__label">{t('dispatch.insight.stops')}</span>
          <span className="limit-row__value mono">{fmtNumber(view.stopCount)}</span>
        </div>
      )}
      {cashLimitLoading ? (
        <p className="state__hint">{t('dispatch.insight.codLoading')}</p>
      ) : cashLimit == null ? (
        <div className="dispatch-note dispatch-note--danger" role="alert">
          <Icon name="alert" size={14} />
          <span>
            <strong>{t('dispatch.insight.codMissingTitle')}</strong> {t('dispatch.insight.codMissingHint')}
          </span>
        </div>
      ) : (
        <>
          <LimitRow
            label={t('dispatch.insight.codFloat')}
            value={view.codTotal}
            limit={cashLimit}
            over={cashOver}
          >
            <bdi>{fmtCurrency(view.codTotal, currency ?? undefined)}</bdi>
            {' / '}
            <bdi>{fmtNumber(cashLimit)}</bdi>
          </LimitRow>
          {cashLimitScope ? (
            <p className="dispatch-side__meta">
              {fillNodes(t('dispatch.insight.limitSetBy'), {
                scope: <bdi>{policyScopeLabel(cashLimitScope, t)}</bdi>,
              })}
            </p>
          ) : null}
        </>
      )}
      {stopsOver ? (
        <div className="dispatch-note dispatch-note--warn">
          <Icon name="alert" size={14} />
          <span>{t('dispatch.insight.stopsOver')}</span>
        </div>
      ) : null}
      {cashOver ? (
        <div className="dispatch-note dispatch-note--danger">
          <Icon name="alert" size={14} />
          <span>
            {fillNodes(t('dispatch.insight.cashOver'), {
              amount: <bdi>{fmtCurrency(view.codTotal - cashLimit, currency ?? undefined)}</bdi>,
            })}
          </span>
        </div>
      ) : null}
    </section>
  );
}

/** Who has the run, what they answered, and answering for them. */
export function RunAssignment({
  view,
  assignment,
  canRespond,
  respondDisabledReason,
  isResponding,
  onRespond,
}: {
  view: DispatchRunView;
  assignment: RouteRunAssignmentRow | undefined;
  canRespond: boolean;
  respondDisabledReason: string | undefined;
  isResponding: boolean;
  onRespond: (action: RouteAssignmentResponseAction) => void;
}) {
  const { t, fmtDateTime, fmtTime } = useI18n();
  const at = (value: string) => fmtDateTime(value, NUMERIC_DATE_TIME);
  const facts: Array<[string, ReactNode]> = [
    [view.partnerOwned ? t('dispatch.partnerVehicle') : t('dispatch.kv.driver'), view.owner],
    [t('dispatch.kv.vehicle'), <bdi key="vehicle">{view.vehicle}</bdi>],
  ];
  if (view.run.planned_start_at) {
    facts.push([
      t('dispatch.insight.starts'),
      <bdi key="start">{fmtTime(view.run.planned_start_at, HOUR_MINUTE)}</bdi>,
    ]);
  }
  if (assignment) {
    facts.push([t('dispatch.kv.assignmentMode'), assignmentLabel(assignment.assignment_mode, t)]);
    facts.push([
      t('dispatch.kv.assignmentStatus'),
      <Chip
        key="status"
        size="xs"
        kind={statusTone('route_run_assignment_status', assignment.assignment_status) as ChipKind}
        label={assignmentLabel(assignment.assignment_status, t)}
      />,
    ]);
  }
  const reply = assignment
    ? [
        assignment.acknowledged_at &&
          fill(t('dispatch.assignment.acknowledged'), { time: at(assignment.acknowledged_at) }),
        assignment.accepted_at &&
          fill(t('dispatch.assignment.accepted'), { time: at(assignment.accepted_at) }),
        assignment.refused_at && fill(t('dispatch.assignment.refused'), { time: at(assignment.refused_at) }),
        assignment.refusal_reason &&
          fill(t('dispatch.assignment.reason'), { reason: assignment.refusal_reason }),
        assignment.response_notes &&
          fill(t('dispatch.assignment.notes'), { notes: assignment.response_notes }),
      ].filter((line): line is string => Boolean(line))
    : [];
  const actions = routeAssignmentResponseActions(assignment?.assignment_status);
  return (
    <section className="dispatch-side__section" data-testid="route_run_assignments-card">
      <h3 className="dispatch-side__title">{t('dispatch.assignment.title')}</h3>
      <dl className="dispatch-facts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {!assignment ? <p className="state__hint">{t('dispatch.assignment.none')}</p> : null}
      {reply.map((line) => (
        <p key={line} className="dispatch-side__meta">
          {line}
        </p>
      ))}
      {actions.length > 0 ? (
        <div className="dispatch-side__actions">
          {actions.map((action) => (
            <Button
              key={action}
              size="sm"
              kind={action === 'route_runs.refuse_assignment' ? 'danger' : undefined}
              label={routeAssignmentResponseActionLabel(action, t)}
              disabled={!canRespond || isResponding}
              title={!canRespond ? respondDisabledReason : undefined}
              onClick={() => onRespond(action)}
            />
          ))}
        </div>
      ) : assignment ? (
        <p className="dispatch-side__meta">{t('dispatch.assignment.complete')}</p>
      ) : null}
    </section>
  );
}

/** Stops the driver asked to hand over from the mobile app. Read with the run that is open. */
export function RunDriverRequests({
  runId,
  driverLabelForId,
}: {
  runId: string;
  driverLabelForId: (id: string | null | undefined) => string;
}) {
  const { t, fmtNumber } = useI18n();
  const canMoveStops = useCapability(CAP.ROUTES_WRITE);
  const query = useStopHandoverRequests(runId, canMoveStops);
  const requests = query.data ?? [];
  if (!canMoveStops) return null;
  return (
    <section className="dispatch-side__section" data-testid="fieldops-reassign-requests-card">
      <h3 className="dispatch-side__title">
        {t('dispatch.assignment.mobileRequests')}
        {requests.length > 0 ? <span className="dispatch-count">{fmtNumber(requests.length)}</span> : null}
      </h3>
      {query.isError ? (
        <StateView kind="error" onRetry={() => void query.refetch()} />
      ) : query.isPending ? (
        <StateView kind="loading" />
      ) : requests.length === 0 ? (
        <p className="state__hint">{t('dispatch.assignment.noRequests')}</p>
      ) : (
        <ul className="dispatch-log">
          {requests.map((request) => (
            <li key={request.id}>
              <bdi className="mono">
                {request.tracking_number ??
                  shipmentShortLabel(request.shipment_id ?? request.route_stop_id, t)}
              </bdi>
              {request.target_driver_user_id ? (
                <span>
                  {fill(t('dispatch.assignment.toDriver'), {
                    driver: request.target_driver_name ?? driverLabelForId(request.target_driver_user_id),
                  })}
                </span>
              ) : null}
              {request.reason ? (
                <span>{fill(t('dispatch.assignment.reason'), { reason: request.reason })}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The audit trail and the resolved policy: needed to explain a run, not to work it. */
export function RunRulesAndHistory({
  runId,
  policy,
  tenantId,
  assignmentEvents,
  stopMoves,
}: {
  runId: string;
  policy: SettingsResolution | undefined;
  tenantId: string | undefined;
  assignmentEvents: RouteRunAssignmentEventRow[];
  stopMoves: RouteStopReassignEventRow[];
}) {
  const { t } = useI18n();
  const events = assignmentEvents.filter((event) => event.route_run_id === runId);
  const moves = stopMoves.filter(
    (move) => move.source_route_run_id === runId || move.target_route_run_id === runId,
  );
  return (
    <>
      <section className="dispatch-side__section" data-testid="route_stop_reassignment_events-card">
        <h3 className="dispatch-side__title">{t('dispatch.assignment.reassignHistory')}</h3>
        {moves.length === 0 ? (
          <p className="state__hint">{t('dispatch.assignment.noReassigns')}</p>
        ) : (
          <ul className="dispatch-log">
            {moves.map((move) => (
              <li key={move.id}>
                <bdi className="mono">{shipmentShortLabel(move.shipment_id, t)}</bdi>
                <span>
                  {move.source_route_run_id === runId
                    ? t('dispatch.assignment.movedOut')
                    : t('dispatch.assignment.movedIn')}
                  {' · '}
                  {assignmentLabel(move.event_type, t)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="dispatch-side__section" data-testid="route_run_assignment_events-card">
        <h3 className="dispatch-side__title">{t('dispatch.assignment.history')}</h3>
        {events.length === 0 ? (
          <p className="state__hint">{t('dispatch.assignment.noEvents')}</p>
        ) : (
          <ul className="dispatch-log">
            {events.map((event) => (
              <li key={event.id}>
                <span>{assignmentLabel(event.event_type, t)}</span>
                <span>
                  {event.from_status ? assignmentLabel(event.from_status, t) : t('dispatch.assignment.start')}{' '}
                  <Icon name="arrowR" size={11} /> {assignmentLabel(event.to_status, t)}
                </span>
                <bdi className="mono">{`v${event.assignment_version}`}</bdi>
              </li>
            ))}
          </ul>
        )}
      </section>
      {policy ? (
        <section className="dispatch-side__section">
          <h3 className="dispatch-side__title">
            {t('dispatch.insight.policy')}
            <Chip size="xs" kind="info" label={policyScopeLabel(policy.resolved_from, t)} />
            {/* Route runs are scoped to the tenant. */}
            <ScopePill scopeType="tenant" scopeId={tenantId} />
          </h3>
          <LadderViz resolution={policy} />
        </section>
      ) : null}
    </>
  );
}

export function AssignmentRefusalForm({
  onCancel,
  onSubmit,
}: {
  onCancel: () => void;
  onSubmit: (payload: RouteRunAssignmentResponseParams) => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const trimmedReason = reason.trim();
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!trimmedReason) return;
    onSubmit({
      refusal_reason: trimmedReason,
      response_notes: notes.trim() || undefined,
    });
  }
  return (
    <form onSubmit={handleSubmit} style={{ display: 'grid', gap: '10px' }}>
      <label className="field">
        <span>{t('dispatch.assignment.refusalReason')}</span>
        <textarea
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          rows={3}
          placeholder={t('dispatch.assignment.refusalPlaceholder')}
          required
        />
      </label>
      <label className="field">
        <span>{t('dispatch.assignment.responseNotes')}</span>
        <textarea
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          rows={3}
          placeholder={t('dispatch.assignment.notesPlaceholder')}
        />
      </label>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
        <Button type="button" kind="ghost" label={t('common.cancel')} onClick={onCancel} />
        <Button
          type="submit"
          kind="danger"
          label={t('dispatch.assignment.recordRefusal')}
          disabled={!trimmedReason}
        />
      </div>
    </form>
  );
}
