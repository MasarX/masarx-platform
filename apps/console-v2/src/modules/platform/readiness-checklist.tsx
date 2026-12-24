// What is left to do before an organization is ready: what stops it first, then what can
// wait, then what is done. Every line leads to the screen where it is fixed.
import type { ReactNode } from 'react';
import { Chip, type ChipKind } from '@/components/Chip';
import { catalogLabel } from '@/lib/decision-labels';
import { fill, useI18n, type Translate } from '@/lib/i18n';
import type {
  OnboardingReadinessComponent,
  OnboardingReadinessFinding,
  UiOnboardingReadiness,
} from '@/types/domain';
import { settingName } from './setting-labels';

type AreaKey = 'settings_defaults' | 'workflow_bindings' | 'integration_plugins' | 'label_design';
type AreaState = 'stops' | 'waits' | 'done' | 'notNeeded';

interface Area {
  key: AreaKey;
  component: OnboardingReadinessComponent;
  findings: OnboardingReadinessFinding[];
  state: AreaState;
}

const AREA_NAME: Record<AreaKey, string> = {
  settings_defaults: 'settingsDefaults2',
  workflow_bindings: 'workflowBindings2',
  integration_plugins: 'integrationPlugins2',
  label_design: 'labelDesign2',
};
const AREA_HREF: Record<AreaKey, string> = {
  settings_defaults: '/platform/config',
  workflow_bindings: '/workflows/bindings',
  integration_plugins: '/integrations/catalog',
  label_design: '/platform/labels',
};
const STATE_ORDER: Record<AreaState, number> = { stops: 0, waits: 1, done: 2, notNeeded: 3 };
const STATE_CHIP: Record<AreaState, ChipKind> = {
  stops: 'danger',
  waits: 'warn',
  done: 'good',
  notNeeded: 'neutral',
};

// Past this many, the findings of an area start closed.
const OPEN_FINDINGS_LIMIT = 5;

export function readinessLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  return value
    .trim()
    .replace(/^plg[_-]/i, '')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\b\w/g, (match) => match.toUpperCase());
}

export function readinessStatusLabel(value: unknown, t: Translate, fallback: string): string {
  return catalogLabel(t, 'platformOnboardingReadiness.status', value) ?? readinessLabel(value, fallback);
}

function readinessMessage(value: unknown, t: Translate): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  return value
    .trim()
    .replace(
      /\b(tenant|client|sender)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      (_match, scope: string) => t(`platformOnboardingReadiness.helpers.inlineScope.${scope.toLowerCase()}`),
    )
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      t('platformOnboardingReadiness.helpers.selectedScope'),
    )
    .replace(/\b[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+\b/gi, (token) =>
      catalogLabel(t, 'platformSettings.name', token) ? settingName(token, t) : readinessLabel(token, token),
    );
}

function areaState(
  component: OnboardingReadinessComponent,
  findings: OnboardingReadinessFinding[],
): AreaState {
  if (component.status === 'blocked' || (component.blocking_count ?? 0) > 0) return 'stops';
  if (findings.some((finding) => finding.severity === 'blocking')) return 'stops';
  if (component.status === 'not_applicable') return 'notNeeded';
  if (component.status === 'healthy' || component.status === 'ready') {
    return (component.warning_count ?? 0) > 0 ? 'waits' : 'done';
  }
  return 'waits';
}

function orderedAreas(data: UiOnboardingReadiness): Area[] {
  const entries: Array<[AreaKey, OnboardingReadinessComponent | undefined]> = [
    ['settings_defaults', data.settings_defaults],
    ['workflow_bindings', data.workflow_bindings],
    ['integration_plugins', data.integration_plugins],
    ['label_design', data.label_design],
  ];
  return entries
    .flatMap(([key, component]) => {
      if (!component) return [];
      const findings = data.blocking_findings.filter((finding) => finding.component === key);
      return [{ key, component, findings, state: areaState(component, findings) }];
    })
    .sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]);
}

/** Only settings can be opened one by one; the other screens open on their list. */
function findingHref(finding: OnboardingReadinessFinding, data: UiOnboardingReadiness): string | null {
  const category = typeof finding.category === 'string' ? finding.category : '';
  if (!category) return null;
  const params = new URLSearchParams({ category, scope_type: data.scope_type });
  if (data.scope_id) params.set('scope_id', data.scope_id);
  return `/platform/config?${params.toString()}`;
}

function FindingList({
  findings,
  data,
}: {
  findings: OnboardingReadinessFinding[];
  data: UiOnboardingReadiness;
}) {
  const { t, tCount } = useI18n();
  const list = (
    <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'grid', gap: '8px' }}>
      {findings.map((finding, index) => {
        const message = readinessMessage(finding.message, t);
        const action = readinessMessage(finding.action, t);
        const href = findingHref(finding, data);
        const title = catalogLabel(t, 'platformOnboardingReadiness.finding', finding.code);
        return (
          <li
            key={`${finding.code}-${index}`}
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: '4px 12px',
              alignItems: 'baseline',
              fontSize: '12px',
            }}
          >
            <div style={{ flex: '1 1 220px', minWidth: 0, overflowWrap: 'anywhere' }}>
              <div style={{ fontWeight: 500 }}>
                {title ?? (
                  <bdi>
                    {readinessLabel(finding.code, t('platformOnboardingReadiness.helpers.readinessItem'))}
                  </bdi>
                )}
              </div>
              {/* The server writes these two in English. */}
              {message ? (
                <div style={{ color: 'var(--ink-2)' }}>
                  <bdi lang="en">{message}</bdi>
                </div>
              ) : null}
              {action ? (
                <div style={{ color: 'var(--ink-2)' }}>
                  <bdi lang="en">{action}</bdi>
                </div>
              ) : null}
            </div>
            {href ? (
              <a className="btn btn--sm" href={href}>
                {t('platformOnboardingReadiness.checklist.openSetting')}
              </a>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
  if (findings.length <= OPEN_FINDINGS_LIMIT) return list;
  return (
    <details style={{ marginTop: '6px' }}>
      <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent-ink)', padding: '4px 0' }}>
        {tCount('platformOnboardingReadiness.checklist.showFindings', findings.length)}
      </summary>
      {list}
    </details>
  );
}

function ChecklistLine({
  title,
  detail,
  state,
  action,
  children,
}: {
  title: string;
  detail?: ReactNode;
  state: AreaState;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <li className="card" style={{ padding: '12px 14px' }} data-state={state}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px 12px' }}>
        <Chip
          label={t(`platformOnboardingReadiness.checklist.${state}`)}
          kind={STATE_CHIP[state]}
          size="xs"
        />
        <div style={{ flex: '1 1 180px', minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: '13px', fontWeight: 600 }}>{title}</h3>
          {detail ? <div style={{ fontSize: '12px', color: 'var(--ink-2)' }}>{detail}</div> : null}
        </div>
        {action}
      </div>
      {children}
    </li>
  );
}

function areaCount(
  component: OnboardingReadinessComponent,
  fmtNumber: (value: number) => string,
): string | null {
  const present = component.present_count ?? component.healthy_count;
  if (present === undefined) return null;
  return `${fmtNumber(present)}/${fmtNumber(component.required_count ?? present)}`;
}

/** One sentence for the whole organization, from the areas below it. */
export function ReadinessSummary({ data }: { data: UiOnboardingReadiness }) {
  const { t, tCount } = useI18n();
  const areas = orderedAreas(data);
  const known = new Set<string>(areas.map((area) => area.key));
  const others = data.blocking_findings.filter((finding) => !known.has(finding.component)).length;
  const stops = areas.filter((area) => area.state === 'stops').length + others;
  const waits = areas.filter((area) => area.state === 'waits').length;
  if (stops === 0 && waits === 0) return <>{t('platformOnboardingReadiness.checklist.nothingLeft')}</>;
  return (
    <>
      {fill(t('platformOnboardingReadiness.checklist.leftSummary'), {
        stops: tCount('platformOnboardingReadiness.checklist.stopsCount', stops),
        waits: tCount('platformOnboardingReadiness.checklist.waitsCount', waits),
      })}
    </>
  );
}

export function ReadinessChecklist({ data }: { data: UiOnboardingReadiness }) {
  const { t, tCount, fmtNumber } = useI18n();
  const areas = orderedAreas(data);
  const known = new Set<string>(areas.map((area) => area.key));
  const others = data.blocking_findings.filter((finding) => !known.has(finding.component));
  return (
    <ol
      aria-label={t('platformOnboardingReadiness.checklist.title')}
      style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '8px' }}
      data-testid="onboarding-readiness-checklist"
    >
      {others.length > 0 ? (
        <ChecklistLine title={t('platformOnboardingReadiness.checklist.other')} state="stops">
          <FindingList findings={others} data={data} />
        </ChecklistLine>
      ) : null}
      {areas.map(({ key, component, findings, state }) => {
        const count = areaCount(component, fmtNumber);
        const blocking = component.blocking_count ?? 0;
        const warnings = component.warning_count ?? 0;
        const open = state === 'stops' || state === 'waits';
        const title = t(`platformOnboardingReadiness.onboardingReadinessModule.${AREA_NAME[key]}`);
        return (
          <ChecklistLine
            key={key}
            title={title}
            state={state}
            detail={
              <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0 10px' }}>
                {count ? <bdi>{count}</bdi> : null}
                {blocking > 0 ? (
                  <span>{tCount('platformOnboardingReadiness.checklist.stopsCount', blocking)}</span>
                ) : null}
                {warnings > 0 ? (
                  <span>{tCount('platformOnboardingReadiness.checklist.waitsCount', warnings)}</span>
                ) : null}
              </span>
            }
            action={
              <a
                className={`btn btn--sm ${state === 'stops' ? 'btn--primary' : ''}`}
                href={AREA_HREF[key]}
                aria-label={fill(
                  t(
                    open
                      ? 'platformOnboardingReadiness.checklist.fixArea'
                      : 'platformOnboardingReadiness.checklist.openArea',
                  ),
                  { area: title },
                )}
              >
                {t(
                  open
                    ? 'platformOnboardingReadiness.checklist.fix'
                    : 'platformOnboardingReadiness.checklist.open',
                )}
              </a>
            }
          >
            {findings.length > 0 ? <FindingList findings={findings} data={data} /> : null}
          </ChecklistLine>
        );
      })}
    </ol>
  );
}

/** One short line per area, without links: for a place that only reports how ready something is. */
export function ReadinessAreaStates({ data }: { data: UiOnboardingReadiness }) {
  const { t } = useI18n();
  return (
    <ul
      style={{
        listStyle: 'none',
        margin: 0,
        padding: 0,
        display: 'flex',
        flexWrap: 'wrap',
        gap: '6px 16px',
        fontSize: '12px',
      }}
    >
      {orderedAreas(data).map(({ key, state }) => (
        <li key={key} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          {t(`platformOnboardingReadiness.onboardingReadinessModule.${AREA_NAME[key]}`)}
          <Chip
            label={t(`platformOnboardingReadiness.checklist.${state}`)}
            kind={STATE_CHIP[state]}
            size="xs"
          />
        </li>
      ))}
    </ul>
  );
}
