// _setting-value.ts: finds the value a settings resolution used and writes it in
// plain words. The resolution log stores which version won, not always its value,
// so the value comes from the version the row names. A value is shown only on an
// exact match; it is never guessed from the current setting.
import { useMemo } from 'react';
import { CAP } from '@/lib/capabilities';
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { redactJsonForOperator } from '@/lib/operator-redaction';
import { useResourceList } from '@/lib/queries';
import { getSupabaseClient } from '@/lib/supabase';
import type { ResolutionLadderStep, ResolutionLogRow } from '@/types/domain';

interface SettingsVersionRow extends Record<string, unknown> {
  id: string;
  category?: string;
  scope_type?: string;
  scope_id?: string | null;
  version?: number | null;
  value?: unknown;
}

type Step = ResolutionLadderStep & { version?: number | null };

function stepsOf(row: ResolutionLogRow): Step[] {
  return Array.isArray(row.scope_path) ? (row.scope_path as Step[]) : [];
}

function hasOwnValue(source: object): source is { value: unknown } {
  return 'value' in source && (source as { value: unknown }).value !== undefined;
}

export interface ResolvedSetting {
  /** The winning value, or undefined when no read returns it. */
  value: unknown;
  /** The level whose value the winner replaced, or null when it replaced nothing. */
  replaced: string | null;
  /** The row with each level's value filled in, for the ladder; null without levels. */
  ladder: ResolutionLogRow | null;
}

/** Joins resolution rows to the settings versions they name. */
export function useResolvedSettings(enabled: boolean): (row: ResolutionLogRow) => ResolvedSetting {
  const canReadSettings = useCapability(CAP.SETTINGS_READ);
  const { data } = useResourceList<SettingsVersionRow>('settings_versions', undefined, {
    // The server has no list of setting versions, because values can be private. The log then names the version only.
    enabled: enabled && canReadSettings && !getSupabaseClient(),
    retry: false,
  });
  return useMemo(() => {
    const versions = data?.rows ?? [];
    const byId = new Map(versions.map((version) => [version.id, version]));
    const matchLevel = (category: string, step: Partial<Step>) =>
      step.version == null
        ? undefined
        : versions.find(
            (version) =>
              version.category === category &&
              version.scope_type === step.scope_type &&
              (version.scope_id ?? null) === (step.scope_id ?? null) &&
              version.version === step.version,
          );

    return (row) => {
      const steps = stepsOf(row);
      const winnerIndex = steps.findIndex(
        (step) => step.has_value && step.scope_type === row.winning_scope_type,
      );
      const winner = steps[winnerIndex];
      const versionId = row.winning_settings_version_id ?? row.settings_version_id;
      const version =
        byId.get(String(versionId ?? '')) ??
        matchLevel(row.category, {
          scope_type: row.winning_scope_type,
          scope_id: row.winning_scope_id,
          version: row.winning_version,
        });
      const value = winner && hasOwnValue(winner) ? winner.value : version?.value;

      // Levels run from the widest to the narrowest, by rank.
      const replaced = winner
        ? steps.filter((step) => step.has_value && step.rank < winner.rank).sort((a, b) => b.rank - a.rank)[0]
        : undefined;

      const ladder = steps.length
        ? {
            ...row,
            scope_path: steps.map((step) => {
              if (!step.has_value || hasOwnValue(step)) return step;
              const known = step === winner ? value : matchLevel(row.category, step)?.value;
              return { ...step, value: known ?? { version: step.version } };
            }),
          }
        : null;
      return { value, replaced: replaced?.scope_type ?? null, ladder };
    };
  }, [data]);
}

/** Writes a setting's value in one line; null when there is no value to show. */
export function useSettingValueText(): (value: unknown) => string | null {
  const { t, tCount, fmtNumber, fmtList, locale } = useI18n();
  return useMemo(() => {
    const scalar = (value: unknown): string => {
      if (value == null || value === '') return t('shell.ladder.none');
      if (typeof value === 'boolean') return t(value ? 'common.yes' : 'common.no');
      if (typeof value === 'number') return fmtNumber(value, { maximumSignificantDigits: 21 });
      const text = String(value);
      // A code such as `route_freeze` reads as words in English and stays as stored in Arabic.
      return locale === 'en' && /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(text) ? humanizeToken(text) : text;
    };
    return (raw) => {
      if (raw === undefined) return null;
      const value = redactJsonForOperator(raw);
      if (value === null || typeof value !== 'object') return scalar(value);
      if (Array.isArray(value)) {
        return value.every((item) => item === null || typeof item !== 'object')
          ? fmtList(value.map(scalar))
          : tCount('shell.ladder.policyFields', value.length);
      }
      const entries = Object.entries(value);
      const fields = entries.flatMap(([key, item]) => {
        const label =
          catalogLabel(t, 'shell.ladder.fields', key) ?? (locale === 'en' ? humanizeToken(key) : null);
        return !label || (item !== null && typeof item === 'object') ? [] : [`${label}: ${scalar(item)}`];
      });
      return fields.length
        ? fmtList(fields.slice(0, 2))
        : tCount('shell.ladder.policyFields', entries.length);
    };
  }, [t, tCount, fmtNumber, fmtList, locale]);
}
