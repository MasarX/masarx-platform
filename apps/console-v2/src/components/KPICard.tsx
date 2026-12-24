// KPICard.tsx — single KPI tile (label, value, optional delta + sparkline).
// Mirrors demo `kpiCard({ label, value, tone, delta, spark })`.
// With `onToggle` the tile is a pressed-state filter button: a check icon and an
// accent bar mark the pressed tile, so the state never rests on colour alone.
import type { ReactNode } from 'react';
import { Icon } from './Icon';
import { Sparkline } from './Sparkline';

export type KPITone = 'good' | 'warn' | 'danger' | 'info' | 'neutral';

export interface KPICardProps {
  label: string;
  value: string | number;
  tone?: KPITone;
  delta?: ReactNode;
  spark?: number[];
  className?: string;
  /** Renders the tile as a toggle button (`aria-pressed`). */
  onToggle?: () => void;
  pressed?: boolean;
}

export function KPICard({ label, value, tone = 'neutral', delta, spark, className, onToggle, pressed = false }: KPICardProps) {
  const toggle = Boolean(onToggle);
  const classes = ['kpi', `kpi--${tone}`, toggle ? 'kpi--toggle' : null, className].filter(Boolean).join(' ');
  // A button holds phrasing content only, so toggle tiles use spans styled as blocks.
  const Part = toggle ? 'span' : 'div';
  const body = (
    <>
      <Part className="kpi__label">
        {toggle && pressed ? <Icon name="check" size={11} stroke={2.4} className="kpi__check" /> : null}
        {label}
      </Part>
      <Part className="kpi__value-row">
        <span className="kpi__value">{value}</span>
      </Part>
      {/* Not .mono: Arabic hints keep the UI font and RTL flow (#2468); CSS sets English mono. */}
      {delta != null && delta !== '' ? <Part className="kpi__delta">{delta}</Part> : null}
      {spark && spark.length > 0 ? <Sparkline values={spark} /> : null}
    </>
  );
  if (toggle) {
    return (
      <button type="button" className={classes} aria-pressed={pressed} onClick={onToggle}>
        {body}
      </button>
    );
  }
  return <div className={classes}>{body}</div>;
}
