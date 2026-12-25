// GuidedSteps.tsx: a numbered step bar and the panel of the step that is open.
import { useEffect, useRef, type ReactNode } from 'react';
import { fill, useI18n } from '@/lib/i18n';

export interface GuidedStepDef {
  label: string;
  /** The step can be opened now. The caller still guards every action in it. */
  open: boolean;
  done: boolean;
}

export function GuidedSteps({
  label,
  steps,
  current,
  onSelect,
}: {
  label: string;
  steps: GuidedStepDef[];
  current: number;
  onSelect: (index: number) => void;
}) {
  const { t, fmtNumber } = useI18n();
  return (
    <nav aria-label={label}>
      <ol className="lifecycle" style={{ flexWrap: 'wrap', rowGap: 6, margin: 0, listStyle: 'none' }}>
        {steps.map((step, index) => {
          const active = index === current;
          const done = step.done && !active;
          return (
            <li
              key={step.label}
              className={`lifecycle__step ${active ? 'is-current' : done ? 'is-done' : ''}`}
            >
              <button
                type="button"
                aria-current={active ? 'step' : undefined}
                aria-label={
                  done ? fill(t('integrationsGuidedSteps.doneStep'), { step: step.label }) : step.label
                }
                disabled={!active && !step.open}
                onClick={() => onSelect(index)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  minHeight: 24,
                  padding: 0,
                  border: 0,
                  background: 'none',
                  color: 'inherit',
                  font: 'inherit',
                  cursor: !active && !step.open ? 'default' : 'pointer',
                }}
              >
                <span className="lifecycle__node" aria-hidden="true">
                  {done ? '✓' : fmtNumber(index + 1)}
                </span>
                {step.label}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** One step. Give it a new `key` per step: focus moves to the title when the step changes. */
export function GuidedStep({
  title,
  hint,
  focusTitle,
  children,
  footer,
}: {
  title: string;
  hint?: string;
  focusTitle: boolean;
  children: ReactNode;
  footer: ReactNode;
}) {
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const focusOnMount = useRef(focusTitle);
  useEffect(() => {
    if (focusOnMount.current) titleRef.current?.focus();
  }, []);
  return (
    <section className="card" aria-label={title}>
      <h2 ref={titleRef} tabIndex={-1} style={{ margin: 0, fontSize: 16, outline: 'none' }}>
        {title}
      </h2>
      {hint ? (
        <p className="state__hint" style={{ margin: '4px 0 0' }}>
          {hint}
        </p>
      ) : null}
      <div style={{ marginTop: 14 }}>{children}</div>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginTop: 16,
        }}
      >
        {footer}
      </div>
    </section>
  );
}
