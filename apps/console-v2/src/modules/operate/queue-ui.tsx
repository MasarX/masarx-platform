// queue-ui.tsx: list pieces shared by the pickups, route plan, basket and fleet screens.
import type { KeyboardEvent, ReactNode } from 'react';
import { Chip } from '@/components/Chip';
import type { KPITone } from '@/components/KPICard';
import { lookupRow } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { localizedLookupLabel, resolveKnownLookupFallback, resolveLookupTone } from '@/lib/lookup-label';
import './queue-ui.css';

/** First-column content at phone width; queue-ui.css hides the other cells of the row. */
export function PhoneRow({
  title,
  sub,
  side,
  note,
}: {
  title: ReactNode;
  sub?: ReactNode;
  side?: ReactNode;
  note?: ReactNode;
}) {
  return (
    <span className="phone-row">
      <span className="phone-row__title">{title}</span>
      {sub ? <span className="phone-row__sub">{sub}</span> : null}
      {side ? <span className={`phone-row__side${note ? ' phone-row__side--top' : ''}`}>{side}</span> : null}
      {note ? <span className="phone-row__note">{note}</span> : null}
    </span>
  );
}

export interface Figure<Id extends string> {
  id: Id;
  label: string;
  value: number;
  tone?: KPITone;
  hint?: ReactNode;
}

/** Headline figures that filter the list below. Pressing the active figure shows every row again. */
export function FigureFilters<Id extends string>({
  figures,
  active,
  allId,
  onChange,
  label,
  testId,
}: {
  figures: Array<Figure<Id>>;
  active: Id;
  allId: Id;
  onChange: (id: Id) => void;
  label: string;
  testId?: string;
}) {
  const { fmtNumber } = useI18n();
  return (
    <div
      className={`kpi-strip figure-strip figure-strip--${figures.length}`}
      role="group"
      aria-label={label}
      data-testid={testId}
    >
      {figures.map((figure) => (
        <button
          key={figure.id}
          type="button"
          className={`kpi kpi--${figure.tone ?? 'neutral'} figure-filter`}
          aria-pressed={active === figure.id}
          onClick={() => onChange(active === figure.id ? allId : figure.id)}
        >
          <span className="kpi__label">{figure.label}</span>
          <span className="kpi__value-row">
            <span className="kpi__value">{fmtNumber(figure.value)}</span>
          </span>
          {figure.hint ? <span className="kpi__delta">{figure.hint}</span> : null}
        </button>
      ))}
    </div>
  );
}

export function QueueTabs<Id extends string>({
  tabs,
  active,
  onChange,
  label,
}: {
  tabs: Array<{ id: Id; label: string; count?: number }>;
  active: Id;
  onChange: (id: Id) => void;
  label: string;
}) {
  const { fmtNumber, dir } = useI18n();
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = (index + (dir === 'rtl' ? -step : step) + tabs.length) % tabs.length;
    onChange(tabs[next]!.id);
    (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  }
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={active === tab.id}
          tabIndex={active === tab.id ? 0 : -1}
          className={`tabs__tab queue-tab ${active === tab.id ? 'is-active' : ''}`}
          data-key={tab.id}
          onClick={() => onChange(tab.id)}
          onKeyDown={(event) => onKeyDown(event, index)}
        >
          <span>{tab.label}</span>
          {tab.count == null ? null : <span className="queue-tab__count">{fmtNumber(tab.count)}</span>}
        </button>
      ))}
    </div>
  );
}

/** Small bar beside its own numbers, so the numbers stay readable without the colour. */
export function LoadBar({
  value,
  max,
  text,
  tone,
}: {
  value: number;
  max: number;
  text: string;
  tone?: 'warn' | 'danger';
}) {
  const percent = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <span className={`load-bar${tone ? ` load-bar--${tone}` : ''}`}>
      <span className="load-bar__track" aria-hidden="true">
        <span className="load-bar__fill" style={{ inlineSize: `${percent}%` }} />
      </span>
      <bdi className="load-bar__text">{text}</bdi>
    </span>
  );
}

/** Same label and tone the table uses for a `lookup` column, for places that are not a table cell. */
export function LookupChip({ category, value }: { category: string; value: unknown }) {
  const { locale } = useI18n();
  if (value == null || value === '') return <>—</>;
  const raw = String(value);
  const row = lookupRow(category, raw);
  if (row) {
    return (
      <Chip
        size="xs"
        label={localizedLookupLabel(category, { ...row, label: row.label ?? raw }, locale)}
        kind={resolveLookupTone(category, raw, row)}
      />
    );
  }
  const fallback = resolveKnownLookupFallback(category, raw, locale);
  return (
    <Chip
      size="xs"
      label={fallback?.label ?? raw}
      kind={fallback?.tone ?? 'danger'}
    />
  );
}
