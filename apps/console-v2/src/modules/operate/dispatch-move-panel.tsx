// dispatch-move-panel.tsx — pick the run that takes the selected stops.
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { filterRunViews, type DispatchRunView } from './dispatch-model';

export function DispatchMovePanel({
  count,
  targets,
  targetRunId,
  onTargetChange,
  disabledReason,
  pending,
  currency,
  autoFocus,
  pausedReasonId,
  onSubmit,
  onClose,
}: {
  count: number;
  /** Runs that can take the stops, already checked against tenant, owner and source run. */
  targets: DispatchRunView[];
  targetRunId: string;
  onTargetChange: (runId: string) => void;
  disabledReason: string | undefined;
  pending: boolean;
  currency: string | null;
  /** Opened from a button, rather than alongside a checkbox the user is still working through. */
  autoFocus: boolean;
  pausedReasonId?: string;
  onSubmit: (runId: string) => void;
  onClose: () => void;
}) {
  const { t, tCount, fmtCurrency } = useI18n();
  const groupName = useId();
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [search, setSearch] = useState('');
  const shown = filterRunViews(targets, 'all', search);
  const target = targets.find((view) => view.run.id === targetRunId);

  // Closing gives focus back to what opened the panel, or to what replaced it.
  const formRef = useRef<HTMLFormElement | null>(null);
  useLayoutEffect(() => {
    const form = formRef.current;
    const opener = document.activeElement;
    const container = form?.parentElement;
    return () => {
      const focused = document.activeElement;
      if (focused !== document.body && !form?.contains(focused)) return;
      requestAnimationFrame(() => {
        const target = opener?.isConnected ? opener : container?.querySelector('button:not(:disabled)');
        if (target instanceof HTMLElement) target.focus();
      });
    };
  }, []);

  useEffect(() => {
    if (autoFocus) searchRef.current?.focus();
  }, [autoFocus]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (target && !pending && !disabledReason) onSubmit(target.run.id);
  }

  return (
    <form
      ref={formRef}
      className="dispatch-move"
      data-testid="dispatch-move-panel"
      aria-labelledby={`${groupName}-title`}
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="pane__header">
        <h2 className="dispatch-move__title" id={`${groupName}-title`}>
          {t('dispatch.stops.targetOwner')}
        </h2>
        <Chip size="xs" kind="info" label={tCount('dispatch.runs.stopCount', count)} />
        <button
          type="button"
          className="icon-btn dispatch-move__close"
          aria-label={t('shell.drawer.closeTitle')}
          title={t('shell.drawer.closeTitle')}
          onClick={onClose}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      <p className="dispatch-move__hint">{t('dispatch.stops.newRunHint')}</p>
      <label className="dispatch-search dispatch-move__search">
        <Icon name="search" size={14} />
        <input
          ref={searchRef}
          type="search"
          aria-label={t('dispatch.stops.findRun')}
          placeholder={t('dispatch.runs.searchPlaceholder')}
          value={search}
          disabled={targets.length === 0}
          onChange={(event) => setSearch(event.target.value)}
        />
      </label>
      <div className="dispatch-move__runs" role="radiogroup" aria-labelledby={`${groupName}-title`}>
        {disabledReason || targets.length === 0 ? (
          <p className="dispatch-note dispatch-note--warn" role="status">
            <Icon name="alert" size={14} />
            <span>{disabledReason ?? t('dispatch.stops.noOwner')}</span>
          </p>
        ) : shown.length === 0 ? (
          <p className="dispatch-empty" role="status">
            {t('dispatch.runs.noMatch')}
          </p>
        ) : (
          shown.map((view) => (
            <label
              key={view.run.id}
              className={`dispatch-move__run${view.run.id === targetRunId ? ' is-selected' : ''}`}
            >
              <input
                type="radio"
                name={groupName}
                value={view.run.id}
                checked={view.run.id === targetRunId}
                disabled={pending}
                onChange={() => onTargetChange(view.run.id)}
              />
              <span className="run-row__head">
                <span className="run-row__driver">{view.owner}</span>
                <Chip size="xs" kind={view.statusTone} label={view.statusLabel} />
              </span>
              <span className="run-row__meta">
                <bdi className="mono">{view.label}</bdi>
                <bdi>{view.vehicle}</bdi>
                <span>{tCount('dispatch.runs.stopCount', view.stopCount)}</span>
                <bdi>
                  {fill(t('dispatch.stops.cashAmount'), {
                    amount: fmtCurrency(view.codTotal, currency ?? undefined),
                  })}
                </bdi>
              </span>
            </label>
          ))
        )}
      </div>
      <div className="dispatch-move__foot">
        <Button
          type="submit"
          kind="primary"
          iconName="check"
          label={tCount('dispatch.stops.moveSelected', count)}
          capability={CAP.ROUTES_WRITE}
          disabled={pending || !target || Boolean(disabledReason)}
          title={disabledReason}
          pausedReasonId={pausedReasonId}
          testId="dispatch-move-submit"
        />
        <Button kind="ghost" label={t('common.cancel')} onClick={onClose} />
      </div>
    </form>
  );
}
