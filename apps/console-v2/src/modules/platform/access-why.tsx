// Why one role may or may not do one thing. Loads when a cell of the access table opens.
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { CapabilityEvalDrilldown } from '@/components/CapabilityEvalDrilldown';
import { Chip, type ChipKind } from '@/components/Chip';
import { CAP } from '@/lib/capabilities';
import { fillNodes, useI18n } from '@/lib/i18n';
import { useUserCapabilityEval } from '@/lib/queries';
import { type AccessAnswer, type AccessDecision, type MatrixRole } from './access-matrix';
import { roleLabel } from './role-labels';
import { settingLevel } from './setting-labels';

const ANSWER_CHIP: Record<AccessAnswer, ChipKind> = {
  allowed: 'good',
  partly: 'warn',
  roleOnly: 'warn',
  notAllowed: 'neutral',
};
const PEOPLE_SHOWN = 8;
import { AccessLadder, type MatrixPerson, type ScopeStep } from './access-role-matrix';

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="kvgrid__row">
      <span className="kvgrid__key">{label}</span>
      <span className="kvgrid__val">{children}</span>
    </div>
  );
}

/** Asks the server about one person, in that person's own scope. */
function PersonCheck({ permission, person }: { permission: string; person: MatrixPerson }) {
  const { t } = useI18n();
  const result = useUserCapabilityEval(permission, person.scopeType, person.scopeId ?? null, true, person.id);
  if (result.isLoading) {
    return (
      <p className="state__hint" role="status">
        {t('platformAccess.why.checking')}
      </p>
    );
  }
  if (!result.data) {
    return (
      <p className="state__hint" role="alert">
        {t('platformAccess.why.checkFailed')}
      </p>
    );
  }
  return (
    <CapabilityEvalDrilldown
      userId={person.id}
      capabilityKey={permission}
      scopeType={person.scopeType}
      scopeId={person.scopeId ?? null}
      knownAllowed={result.data.allowed}
      defaultExpanded
      testIdPrefix="access-why-person"
    />
  );
}

export function AccessWhy({
  role,
  permission,
  decision,
  steps,
  winner,
  holders,
  people,
  waiting,
  onRequest,
  onOpenRole,
  onOpenRequests,
}: {
  role: MatrixRole;
  permission: string;
  decision: AccessDecision;
  steps: ScopeStep[];
  winner: string;
  /** People who have the role now. */
  holders: string[];
  people: MatrixPerson[];
  waiting: number;
  onRequest: () => void;
  onOpenRole: (() => void) | null;
  onOpenRequests: () => void;
}) {
  const { t, tCount, locale, fmtDateTime, fmtList } = useI18n();
  const [personId, setPersonId] = useState('');
  const person = people.find((candidate) => candidate.id === personId) ?? null;
  const reason = decision.blocked ? 'blocked' : decision.answer;
  return (
    <div data-testid="access-why" style={{ display: 'grid', gap: 14 }}>
      <div>
        <Chip
          label={t(`platformAccess.matrix.${decision.answer}`)}
          kind={decision.blocked ? 'danger' : ANSWER_CHIP[decision.answer]}
        />
        <p style={{ margin: '8px 0 0' }}>
          {fillNodes(t(`platformAccess.why.${reason}`), {
            role: <bdi>{roleLabel(role.name, t, locale)}</bdi>,
            levels: fmtList(decision.blockedBelow.map((level) => settingLevel(level, t))),
          })}
        </p>
      </div>
      <div className="kvgrid">
        <Fact label={t('platformAccess.why.permissionCode')}>
          <bdi className="mono" dir="ltr">
            {permission}
          </bdi>
        </Fact>
        <Fact label={t('platformAccess.why.policyRule')}>
          {decision.rule ? (
            <bdi className="mono" dir="ltr">
              {decision.rule}
            </bdi>
          ) : (
            t('platformAccess.why.none')
          )}
        </Fact>
        <Fact label={t('platformAccess.why.onRole')}>
          {decision.held
            ? decision.grantedAt
              ? fillNodes(t('platformAccess.why.since'), {
                  when: <bdi>{fmtDateTime(decision.grantedAt)}</bdi>,
                })
              : t('platformAccess.why.yes')
            : t('platformAccess.why.no')}
        </Fact>
      </div>
      <section aria-label={t('platformAccess.why.whoDecides')}>
        <div className="section-eyebrow">{t('platformAccess.why.whoDecides')}</div>
        <AccessLadder steps={steps} winner={winner} idPrefix="access-why-ladder" />
      </section>
      <section aria-label={t('platformAccess.why.people')}>
        <div className="section-eyebrow">{t('platformAccess.why.people')}</div>
        {holders.length === 0 ? (
          <p className="state__hint">{t('platformAccess.accessModule.noActiveAssignees')}</p>
        ) : (
          <ul style={{ margin: 0, paddingInlineStart: 18 }} data-testid="access-why-people">
            {holders.slice(0, PEOPLE_SHOWN).map((holder, index) => (
              <li key={`${holder}-${index}`} style={{ overflowWrap: 'anywhere' }}>
                <bdi>{holder}</bdi>
              </li>
            ))}
            {holders.length > PEOPLE_SHOWN ? (
              <li>{tCount('platformAccess.why.more', holders.length - PEOPLE_SHOWN)}</li>
            ) : null}
          </ul>
        )}
      </section>
      {people.length > 0 ? (
        <div>
          <div className="field">
            <label className="field__label" htmlFor="access-why-person">
              {t('platformAccess.why.checkPerson')}
            </label>
            <select
              id="access-why-person"
              value={personId}
              onChange={(event) => setPersonId(event.target.value)}
            >
              <option value="">{t('platformAccess.why.choosePerson')}</option>
              {people.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.label}
                </option>
              ))}
            </select>
          </div>
          {person ? <PersonCheck key={person.id} permission={permission} person={person} /> : null}
        </div>
      ) : null}
      {waiting > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
          <span style={{ flex: '1 1 160px' }}>{tCount('platformAccess.why.waiting', waiting)}</span>
          <Button label={t('platformAccess.why.review')} size="sm" kind="ghost" onClick={onOpenRequests} />
        </div>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Button
          label={t('platformAccess.why.request')}
          kind="primary"
          size="sm"
          capability={CAP.ACCESS_POLICY_READ}
          onClick={onRequest}
        />
        {onOpenRole ? (
          <Button label={t('platformAccess.why.openRole')} kind="ghost" size="sm" onClick={onOpenRole} />
        ) : null}
      </div>
    </div>
  );
}
