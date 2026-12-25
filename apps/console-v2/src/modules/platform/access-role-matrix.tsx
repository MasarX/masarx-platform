// The first answer on Access control: which role may do what. Each cell opens its reason.
import { useMemo, useState } from 'react';
import { type ChipKind } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { StateView } from '@/components/StateView';
import { formatCapabilityLabel } from '@/lib/capabilities';
import { catalogLabel } from '@/lib/decision-labels';
import { fill, useI18n, type Translate } from '@/lib/i18n';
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
