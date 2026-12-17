// LadderViz.tsx — visualises the override-ladder walk for a SettingsResolution
// or a canonical `settings_resolution_log` row.
//
// Each step shows its rank, localized scope and policy summary. The
// matching scope (resolved_from / winning_scope_type AND step.has_value) gets
// `is-match`; scopes without a value get `is-dim`.
//
// SCHEMA-DRIFT NOTE (W14-6 — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §8):
// LadderViz is dual-shape:
//   • SettingsResolution — the in-flight resolver result
//     (`SettingsResolution['ladder_path']` + `resolved_from`). Used by
//     feature-flags, mobile-policy, dispatch, tracking-map, config, bindings
//     where the resolver output is fed live.
//   • ResolutionLogRow   — the persisted canonical row from
//     `public.settings_resolution_log` (`scope_path` JSONB +
//     `winning_scope_type`). Used by the Insights resolution-log drawer.
// A small normalize() pass collapses both into the same display contract.
import type { ReactNode } from 'react';
import { catalogLabel, policyScopeLabel } from '../lib/decision-labels';
import { fillNodes, useFmtList, useFmtNumber, useT, useTCount } from '../lib/i18n';
import type { ResolutionLogRow, SettingsResolution } from '../types/domain';

type LadderInput = SettingsResolution | ResolutionLogRow | null | undefined;

interface NormalizedStep {
  rank: number;
  scope_type: string;
  has_value: boolean;
  value: unknown;
}

interface NormalizedResolution {
  steps: NormalizedStep[];
  winning_scope_type: string;
}

export interface LadderVizProps {
  resolution: LadderInput;
  className?: string;
}

function isResolutionLogRow(input: NonNullable<LadderInput>): input is ResolutionLogRow {
  return (
    typeof (input as ResolutionLogRow).winning_scope_type === 'string' &&
    Array.isArray((input as ResolutionLogRow).scope_path)
  );
}

function isSettingsResolution(
  input: NonNullable<LadderInput>,
): input is SettingsResolution {
  return (
    typeof (input as SettingsResolution).resolved_from === 'string' &&
    Array.isArray((input as SettingsResolution).ladder_path)
  );
}

function normalize(input: LadderInput): NormalizedResolution | null {
  if (!input) return null;
  const persisted = isResolutionLogRow(input);
  if (!persisted && !isSettingsResolution(input)) return null;
  const steps = persisted ? input.scope_path : input.ladder_path;
  return {
    steps: steps.map((s) => ({
      rank: typeof s.rank === 'number' ? s.rank : 0,
      scope_type: String(s.scope_type ?? '').toLowerCase(),
      has_value: !!s.has_value,
      value: s.value,
    })),
    winning_scope_type: String(persisted ? input.winning_scope_type : input.resolved_from).toLowerCase(),
  };
}

export function LadderViz({ resolution, className }: LadderVizProps) {
  const t = useT();
  const tCount = useTCount();
  const fmtList = useFmtList();
  const fmtNumber = useFmtNumber();

  // Let Intl join placeholders so its punctuation and conjunctions stay outside each isolate.
  function isolatedList(items: string[]) {
    const values: Record<string, ReactNode> = {};
    const placeholders = items.map((item, index) => {
      values[index] = <bdi>{item}</bdi>;
      return `{${index}}`;
    });
    return fillNodes(fmtList(placeholders), values);
  }

  // A policy threshold may be smaller than the default three decimal places.
  function formatScalar(value: unknown) {
    if (value == null) return t('shell.ladder.none');
    if (typeof value === 'boolean') return t(value ? 'common.yes' : 'common.no');
    // A JSON fragment or an identifier is not display text, even under a known field.
    if (typeof value === 'object' || (typeof value === 'string' && /_|^\s*(?:\[|\{\s*["}])/.test(value))) {
      return t('common.notAvailable');
    }
    return typeof value === 'number'
      ? fmtNumber(value, { maximumSignificantDigits: 21 })
      : String(value);
  }

  function formatLadderValue(v: unknown) {
    if (Array.isArray(v)) return isolatedList(v.map(formatScalar));
    if (typeof v !== 'object' || v === null) {
      return <bdi>{formatScalar(v)}</bdi>;
    }
    const entries = Object.entries(v);
    // Only summarize known fields. Unrecognized payloads get a localized field count.
    const fields = entries.flatMap(([key, value]) => {
      const label = catalogLabel(t, 'shell.ladder.fields', key);
      if (!label || (value != null && typeof value === 'object')) return [];
      return [`${label}: ${formatScalar(value)}`];
    }).slice(0, 3);
    return fields.length ? isolatedList(fields) : tCount('shell.ladder.policyFields', entries.length);
  }

  const classes = ['ladder', 'ladder--policy', className].filter(Boolean).join(' ');
  const normalized = normalize(resolution);
  if (!normalized) {
    return <div className={classes} />;
  }
  return (
    <div className={classes}>
      {normalized.steps.map((step, i) => {
        const isMatch =
          normalized.winning_scope_type === step.scope_type && step.has_value;
        const stepClasses = [
          'ladder__step',
          isMatch ? 'is-match' : '',
          !isMatch && !step.has_value ? 'is-dim' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return (
          <div key={`${step.rank}-${step.scope_type}-${i}`} className={stepClasses}>
            <span className="ladder__rank">{fmtNumber(step.rank)}</span>
            <span className="ladder__level">{policyScopeLabel(step.scope_type, t)}</span>
            <span className="ladder__value">
              {step.has_value ? formatLadderValue(step.value) : t('shell.ladder.inherit')}
            </span>
          </div>
        );
      })}
    </div>
  );
}
