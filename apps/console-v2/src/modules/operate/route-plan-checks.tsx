// route-plan-checks.tsx: runs the plan validator and shows the result of every check.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import type { RoutePlanConstraintCheck } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { LookupChip } from './queue-ui';
import './route-plans.css';

type CheckState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'ready'; items: RoutePlanConstraintCheck[]; fail_count: number }
  | { kind: 'error' };

export function PlanValidatePanel({
  planId,
  run,
}: {
  planId: string;
  run: (planId: string) => Promise<{ items: RoutePlanConstraintCheck[]; fail_count: number }>;
}) {
  const { t, tCount, fmtNumber } = useI18n();
  const [state, setState] = useState<CheckState>({ kind: 'idle' });

  async function handleRun() {
    setState({ kind: 'loading' });
    try {
      const res = await run(planId);
      setState({ kind: 'ready', items: res.items, fail_count: res.fail_count });
    } catch {
      setState({ kind: 'error' });
    }
  }

  return (
    <section className="plan-checks" aria-label={t('routePlans.actions.validateConstraints')}>
      <div className="plan-checks__head">
        <h4 className="eyebrow">{t('routePlans.actions.validateConstraints')}</h4>
        {state.kind === 'loading' ? null : (
          <Button
            size="sm"
            label={
              state.kind === 'idle' ? t('routePlans.actions.runValidation') : t('routePlans.validate.again')
            }
            iconName={state.kind === 'idle' ? 'check' : 'refresh'}
            kind="ghost"
            capability={CAP.ROUTE_PLANS_READ}
            onClick={() => void handleRun()}
          />
        )}
      </div>
      {state.kind === 'idle' ? <p className="state__hint">{t('routePlans.validate.idle')}</p> : null}
      {state.kind === 'loading' ? <StateView kind="loading" /> : null}
      {state.kind === 'error' ? <StateView kind="error" hint={t('routePlans.validate.failed')} /> : null}
      {state.kind === 'ready' ? (
        <div role="status">
          <p
            className={state.fail_count > 0 ? 'plan-checks__sum plan-checks__sum--warn' : 'plan-checks__sum'}
          >
            {state.fail_count > 0
              ? tCount('routePlans.validate.warningCount', state.fail_count)
              : t('routePlans.validate.allPassed')}
          </p>
          <ul className="plan-checks__list">
            {state.items.map((check) => (
              <li key={check.name}>
                <LookupChip category="constraint_check_status" value={check.status} />
                <span className="plan-checks__name">
                  <bdi>{check.name}</bdi>
                  {check.detail ? (
                    <small>
                      <bdi>{check.detail}</bdi>
                    </small>
                  ) : null}
                </span>
                <span className="plan-checks__count">
                  {fill(t('routePlans.validate.passFail'), {
                    passed: fmtNumber(check.passed),
                    failed: fmtNumber(check.failed),
                  })}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
