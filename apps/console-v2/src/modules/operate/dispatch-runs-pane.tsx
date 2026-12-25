// dispatch-runs-pane.tsx — the run list: search, quick filters, and one dense row per run.
import { useState, type DragEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { CAP } from '@/lib/capabilities';
import { fill, HOUR_MINUTE, useI18n } from '@/lib/i18n';
import { filterRunViews, type DispatchRunFilter, type DispatchRunView } from './dispatch-model';

const FILTERS = [
  { key: 'all', path: 'dispatch.runs.filterAll' },
  { key: 'toDepart', path: 'dispatch.runs.filterToDepart' },
  { key: 'atRisk', path: 'dispatch.runs.filterAtRisk' },
  { key: 'partner', path: 'dispatch.runs.filterPartner' },
] as const satisfies ReadonlyArray<{ key: DispatchRunFilter; path: string }>;

/** Loaded or closed stops out of all, as words for screen readers and a bar for everyone else. */
export function RunProgress({ progress }: { progress: NonNullable<DispatchRunView['progress']> }) {
  const { t, fmtNumber } = useI18n();
  const { kind, done, total } = progress;
  return (
    <span className={`run-progress${kind === 'loaded' && done > 0 && done < total ? ' is-partial' : ''}`}>
      <span className="run-progress__bar" aria-hidden="true">
        <span style={{ inlineSize: `${(done / total) * 100}%` }} />
      </span>
      <span className="run-progress__text">
        {fill(t(kind === 'closed' ? 'dispatch.runs.closedOf' : 'dispatch.runs.loadedOf'), {
          done: fmtNumber(done),
          total: fmtNumber(total),
        })}
      </span>
    </span>
  );
}

function RunRowText({ view }: { view: DispatchRunView }) {
  const { t, tCount, fmtTime } = useI18n();
  return (
    <>
      <span className="run-row__head">
        <span className="run-row__driver" title={view.owner}>
          {view.owner}
        </span>
        {view.partnerOwned ? <Chip size="xs" label={t('dispatch.partnerVehicle')} /> : null}
        {view.updated ? <Chip size="xs" kind="info" label={t('live.updated')} /> : null}
        <Chip size="xs" kind={view.statusTone} label={view.statusLabel} />
      </span>
      <span className="run-row__meta">
        <bdi className="run-row__id mono">{view.label}</bdi>
        {view.partnerOwned ? null : <bdi>{view.vehicle}</bdi>}
        {view.run.planned_start_at ? (
          <span className="run-row__start">
            {fill(t('dispatch.runs.start'), { time: fmtTime(view.run.planned_start_at, HOUR_MINUTE) })}
          </span>
        ) : null}
        {view.progress ? (
          <RunProgress progress={view.progress} />
        ) : (
          <span className="run-row__stops">{tCount('dispatch.runs.stopCount', view.stopCount)}</span>
        )}
      </span>
    </>
  );
}

/** Search box, quick filters and rows. The phone board and the desktop pane both use it. */
export function RunList({
  views,
  activeRunId,
  emptyState,
  refreshPending,
  movePending,
  pausedReasonId,
  onRefresh,
  onSelect,
  onMoveHere,
  onDropStop,
  rowTestId,
  children,
}: {
  views: DispatchRunView[];
  activeRunId: string | null;
  emptyState: ReactNode;
  refreshPending: boolean;
  movePending: boolean;
  pausedReasonId?: string;
  onRefresh: () => void;
  onSelect: (runId: string) => void;
  onMoveHere: (runId: string) => void;
  /** Desktop only: a stop row was dropped on the run. */
  onDropStop?: (runId: string, stopId: string) => void;
  rowTestId?: (runId: string) => string;
  /** Notices between the tools and the rows. */
  children?: ReactNode;
}) {
  const { t, fmtNumber } = useI18n();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<DispatchRunFilter>('all');
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const shown = filterRunViews(views, filter, search);

  const dropProps = (runId: string) =>
    onDropStop && {
      onDragOver: (event: DragEvent) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setDropTarget(runId);
      },
      onDragLeave: () => setDropTarget((current) => (current === runId ? null : current)),
      onDrop: (event: DragEvent) => {
        event.preventDefault();
        setDropTarget(null);
        const stopId = event.dataTransfer.getData('text/x-stop-id');
        if (stopId) onDropStop(runId, stopId);
      },
    };

  return (
    <>
      <div className="pane__header dispatch-runs__tools">
        <h2 className="pane__title sr-only" id="dispatch-pane-runs-title">
          {t('dispatch.runs.title')}
        </h2>
        <label className="dispatch-search">
          <Icon name="search" size={14} />
          <input
            type="search"
            aria-label={t('dispatch.runs.searchLabel')}
            placeholder={t('dispatch.runs.searchPlaceholder')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <button
          className="icon-btn pane__refresh"
          title={t('common.refresh')}
          type="button"
          aria-label={t('common.refresh')}
          disabled={refreshPending}
          onClick={onRefresh}
        >
          <Icon name="refresh" size={14} />
        </button>
      </div>
      <div className="dispatch-filters" role="group" aria-label={t('dispatch.runs.filterLabel')}>
        {FILTERS.map(({ key, path }) => {
          const count = filterRunViews(views, key, '').length;
          if (key !== 'all' && key !== filter && count === 0) return null;
          return (
            <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {t(path)} <span className="mono">{fmtNumber(count)}</span>
            </button>
          );
        })}
      </div>
      {children}
      <div className="pane__body" role="region" aria-labelledby="dispatch-pane-runs-title" tabIndex={0}>
        {views.length === 0 ? (
          emptyState
        ) : shown.length === 0 ? (
          <div className="dispatch-empty" role="status">
            <p>{t('dispatch.runs.noMatch')}</p>
            <Button
              size="sm"
              label={t('dispatch.runs.showAll')}
              onClick={() => {
                setSearch('');
                setFilter('all');
              }}
            />
          </div>
        ) : (
          shown.map((view) => {
            const { id } = view.run;
            const active = id === activeRunId;
            const activate = () => (view.canMoveHere ? onMoveHere(id) : onSelect(id));
            return (
              <div
                key={id}
                className={[
                  'run-row',
                  active ? 'is-active' : '',
                  dropTarget === id ? 'dnd-over' : '',
                  view.updated ? 'is-updated' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                data-testid={rowTestId?.(id)}
                // The row button below carries the same action for keyboard and screen readers.
                onClick={activate}
                {...dropProps(id)}
              >
                <button
                  type="button"
                  className="run-row__select-btn"
                  aria-current={active || undefined}
                  aria-label={
                    view.canMoveHere
                      ? `${t('dispatch.runs.moveHere')}: ${view.owner}, ${view.label}`
                      : undefined
                  }
                >
                  <RunRowText view={view} />
                </button>
                {view.canMoveHere ? (
                  <Button
                    label={t('dispatch.runs.moveHere')}
                    size="sm"
                    capability={CAP.ROUTES_WRITE}
                    disabled={movePending}
                    pausedReasonId={pausedReasonId}
                    onClick={(event) => {
                      event.stopPropagation();
                      onMoveHere(id);
                    }}
                  />
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
