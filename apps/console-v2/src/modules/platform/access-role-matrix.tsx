// The first answer on Access control: which role may do what. Each cell opens its reason.
import { useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { CapabilityEvalDrilldown } from '@/components/CapabilityEvalDrilldown';
import { Chip, type ChipKind } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { StateView } from '@/components/StateView';
import { CAP, formatCapabilityLabel } from '@/lib/capabilities';
import { catalogLabel } from '@/lib/decision-labels';
import { fill, fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { useUserCapabilityEval } from '@/lib/queries';
import {
  decideAccess,
  permissionGroup,
  type AccessAnswer,
  type AccessDecision,
  type MatrixRole,
  type PolicyDenyRule,
} from './access-matrix';
import { roleLabel } from './role-labels';
import { settingLevel } from './setting-labels';

const ANSWER_CHIP: Record<AccessAnswer, ChipKind> = {
  allowed: 'good',
  partly: 'warn',
  roleOnly: 'warn',
  notAllowed: 'neutral',
};
const ANSWERS: AccessAnswer[] = ['allowed', 'partly', 'roleOnly', 'notAllowed'];
const PEOPLE_SHOWN = 8;
const ROW_HEAD_STYLE = {
  textAlign: 'start',
  padding: 'var(--cell-py) var(--cell-px)',
  borderBottom: '1px solid var(--line)',
} as const;

export interface ScopeStep {
  scope_type: string;
  scope_id: string | null;
}

export interface MatrixPerson {
  id: string;
  label: string;
  scopeType?: string;
  scopeId?: string | null;
}

export function permissionGroupLabel(permission: string, t: Translate): string {
  const group = permissionGroup(permission);
  return (
    catalogLabel(t, 'platformAccess.group', group) ??
    group.replace(/[_-]+/g, ' ').replace(/^\w/, (first) => first.toUpperCase())
  );
}

function startsOnOneRole(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 720px)').matches;
}

/** Shape and colour together, so the answer never depends on colour. */
function AnswerMark({ answer }: { answer: AccessAnswer }) {
  return (
    <span className={`chip chip--xs chip--${ANSWER_CHIP[answer]}`} aria-hidden="true">
      {answer === 'allowed' ? (
        <Icon name="check" size={12} />
      ) : answer === 'partly' ? (
        <span style={{ display: 'inline-block', width: 12, textAlign: 'center' }}>±</span>
      ) : answer === 'roleOnly' ? (
        <Icon name="alert" size={12} />
      ) : (
        <span style={{ display: 'inline-block', width: 12, textAlign: 'center' }}>–</span>
      )}
    </span>
  );
}

export function AccessLadder({
  steps,
  winner,
  idPrefix,
}: {
  steps: ScopeStep[];
  winner: string;
  idPrefix: string;
}) {
  const { t } = useI18n();
  return (
    <div className="ladder" data-testid={idPrefix}>
      {steps.map((step, index) => {
        const isMatch = step.scope_type === winner;
        const scope = settingLevel(step.scope_type, t);
        return (
          <div
            key={`${step.scope_type}-${step.scope_id ?? 'null'}-${index}`}
            className={`ladder__step ${isMatch ? 'is-match' : 'is-dim'}`}
            data-testid={`${idPrefix}-step-${step.scope_type}`}
          >
            <span className="ladder__rank">{String(index + 1)}</span>
            <span className="ladder__level">{scope}</span>
            <span className="ladder__id">
              {step.scope_id
                ? fill(t('platformAccess.accessModule.scopeReference'), { scope })
                : t('platformAccess.accessModule.globalDefault')}
            </span>
            <span className="ladder__value">
              {t(isMatch ? 'platformAccess.accessModule.resolved' : 'platformAccess.accessModule.inherit')}
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function AccessRoleMatrix({
  roles,
  permissions,
  denies,
  scope,
  onOpen,
}: {
  roles: MatrixRole[];
  permissions: string[];
  denies: PolicyDenyRule[];
  scope: { type: string; id: string | null };
  onOpen: (role: MatrixRole, permission: string, decision: AccessDecision) => void;
}) {
  const { t, tCount, locale } = useI18n();
  const [search, setSearch] = useState('');
  const [roleKey, setRoleKey] = useState(() => (startsOnOneRole() ? (roles[0]?.key ?? '') : ''));
  const shownRoles = roles.filter((role) => !roleKey || role.key === roleKey);
  const groups = useMemo(() => {
    const query = search.trim().toLowerCase();
    const byGroup = new Map<string, string[]>();
    for (const permission of permissions) {
      const group = permissionGroupLabel(permission, t);
      const text = `${permission} ${group} ${formatCapabilityLabel(permission, { titleCase: true }, t)}`;
      if (query && !text.toLowerCase().includes(query)) continue;
      byGroup.set(group, [...(byGroup.get(group) ?? []), permission]);
    }
    return [...byGroup.entries()].sort(([a], [b]) => a.localeCompare(b, locale));
  }, [locale, permissions, search, t]);
  const shownCount = groups.reduce((sum, [, list]) => sum + list.length, 0);

  if (roles.length === 0 || permissions.length === 0) {
    return (
      <StateView
        kind="empty"
        title={t('platformAccess.matrix.emptyTitle')}
        hint={t('platformAccess.matrix.emptyHint')}
      />
    );
  }

  return (
    <>
      <div className="dt-toolbar">
        <div className="dt-tb-search">
          <span>
            <Icon name="search" size={12} />
          </span>
          <input
            type="search"
            aria-label={t('platformAccess.matrix.search')}
            placeholder={t('platformAccess.matrix.search')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            data-testid="access-matrix-search"
          />
        </div>
        <span className="field" style={{ marginBottom: 0, minWidth: 0 }}>
          <select
            aria-label={t('platformAccess.matrix.role')}
            value={roleKey}
            onChange={(event) => setRoleKey(event.target.value)}
            data-testid="access-matrix-role"
          >
            <option value="">{t('platformAccess.matrix.allRoles')}</option>
            {roles.map((role) => (
              <option key={role.key} value={role.key}>
                {roleLabel(role.name, t, locale)}
              </option>
            ))}
          </select>
        </span>
        <span className="dt-tb-spacer" />
        <span
          style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 12px', fontSize: 12 }}
          data-testid="access-matrix-legend"
        >
          {ANSWERS.map((answer) => (
            <span key={answer} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <AnswerMark answer={answer} />
              {t(`platformAccess.matrix.${answer}`)}
            </span>
          ))}
        </span>
      </div>
      <p className="sr-only" role="status">
        {tCount('platformAccess.accessModule.permissions2', shownCount)}
      </p>
      {shownCount === 0 ? (
        <StateView
          kind="empty"
          title={t('platformAccess.matrix.noMatchTitle')}
          hint={t('platformAccess.matrix.noMatchHint')}
        />
      ) : (
        <div
          style={{ overflow: 'auto', maxWidth: '100%' }}
          tabIndex={0}
          role="region"
          aria-label={t('platformAccess.matrix.tab')}
        >
          <table className="dt__table" data-testid="access-matrix">
            <thead>
              <tr>
                <th scope="col">{t('platformAccess.matrix.permission')}</th>
                {shownRoles.map((role) => (
                  <th key={role.key} scope="col">
                    <bdi>{roleLabel(role.name, t, locale)}</bdi>
                  </th>
                ))}
              </tr>
            </thead>
            {groups.map(([group, list]) => (
              <tbody key={group}>
                <tr>
                  <th
                    scope="rowgroup"
                    colSpan={shownRoles.length + 1}
                    style={{ ...ROW_HEAD_STYLE, background: 'var(--paper-3)' }}
                  >
                    <bdi>{group}</bdi>
                  </th>
                </tr>
                {list.map((permission) => {
                  const label = formatCapabilityLabel(permission, { titleCase: true }, t);
                  return (
                    <tr key={permission} data-testid={`access-matrix-row-${permission}`}>
                      <th scope="row" style={{ ...ROW_HEAD_STYLE, fontWeight: 400 }} title={permission}>
                        <bdi>{label}</bdi>
                      </th>
                      {shownRoles.map((role) => {
                        const decision = decideAccess(permission, role, denies, scope);
                        return (
                          <td key={role.key}>
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              data-answer={decision.answer}
                              data-testid={`access-matrix-${permission}-${role.key}`}
                              aria-label={fill(t('platformAccess.matrix.cell'), {
                                role: roleLabel(role.name, t, locale),
                                permission: label,
                                answer: t(`platformAccess.matrix.${decision.answer}`),
                              })}
                              onClick={() => onOpen(role, permission, decision)}
                            >
                              <AnswerMark answer={decision.answer} />
                            </button>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </>
  );
}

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
