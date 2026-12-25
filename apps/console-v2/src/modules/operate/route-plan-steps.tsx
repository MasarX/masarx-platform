// route-plan-steps.tsx: the plan's next step first, the other steps one press away.
import type { ReactNode } from 'react';
import { Button } from '@/components/Button';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import './route-plans.css';

export type PlanStepId = 'solve' | 'freeze' | 'publish' | 'apply';

/** The step that moves a plan on from each stage. Applied and later plans have none left. */
const NEXT_STEP: Record<string, PlanStepId> = {
  draft: 'solve',
  solved: 'freeze',
  frozen: 'publish',
  published: 'apply',
};

const STEPS: Array<{ id: PlanStepId; icon: string }> = [
  { id: 'solve', icon: 'play' },
  { id: 'freeze', icon: 'lock' },
  { id: 'publish', icon: 'bolt' },
  { id: 'apply', icon: 'check' },
];

export function PlanNextStep({
  stage,
  stages,
}: {
  stage: string;
  stages: Array<{ id: string; label: string }>;
}) {
  const { t, fmtNumber } = useI18n();
  const index = stages.findIndex((item) => item.id === stage);
  if (index < 0) return null;
  const next = NEXT_STEP[stage];
  return (
    <p className="plan-next">
      {fill(t('routePlans.steps.position'), {
        n: fmtNumber(index + 1),
        total: fmtNumber(stages.length),
        step: stages[index]!.label,
      })}{' '}
      {next
        ? fill(t('routePlans.steps.next'), { step: t(`routePlans.actions.${next}`) })
        : t('routePlans.steps.none')}
    </p>
  );
}

export function PlanStepActions({
  stage,
  disabledReason,
  busy,
  onStep,
  onRebalance,
}: {
  stage: string;
  disabledReason?: string;
  busy: boolean;
  onStep: (step: PlanStepId) => void;
  onRebalance: () => void;
}) {
  const { t } = useI18n();
  const next = NEXT_STEP[stage];
  function stepButton(step: { id: PlanStepId; icon: string }, primary: boolean): ReactNode {
    return (
      <Button
        label={t(`routePlans.actions.${step.id}`)}
        iconName={step.icon}
        kind={primary ? 'primary' : 'ghost'}
        capability={CAP.ROUTE_PLANS_WRITE}
        disabled={Boolean(disabledReason) || busy}
        title={disabledReason}
        onClick={() => onStep(step.id)}
      />
    );
  }
  return (
    <div className="plan-actions">
      <details className="plan-actions__more">
        <summary>{t('routePlans.steps.other')}</summary>
        <ul>
          {STEPS.filter((step) => step.id !== next).map((step) => (
            <li key={step.id}>
              {stepButton(step, false)}
              <span>{t(`routePlans.workflow.${step.id}`)}</span>
            </li>
          ))}
        </ul>
      </details>
      <div className="plan-actions__main">
        <Button
          label={t('routePlans.actions.rebalanceFooter')}
          iconName="rotate"
          kind="ghost"
          capability={CAP.ROUTE_PLANS_WRITE}
          disabled={Boolean(disabledReason)}
          title={disabledReason ?? t('routePlans.workflow.rebalance')}
          onClick={onRebalance}
        />
        {STEPS.filter((step) => step.id === next).map((step) => (
          <span key={step.id}>{stepButton(step, true)}</span>
        ))}
      </div>
    </div>
  );
}
