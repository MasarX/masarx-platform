// Plain names for settings, fields and stored values. A code the catalog does not know
// falls back to readable English, so callers show these labels inside a <bdi>.
import { catalogLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import type { Translate } from '@/lib/i18n';

export type SettingPath = readonly string[];

export interface SettingLeaf {
  path: string[];
  value: unknown;
}

export function settingName(category: string, t: Translate): string {
  return (
    catalogLabel(t, 'platformSettings.name', category) ??
    humanizeToken(category, t('platformSettings.notSet'))
  );
}

export function settingDomain(domain: string, t: Translate): string {
  return catalogLabel(t, 'platformSettings.domain', domain) ?? humanizeToken(domain);
}

export function settingLevel(scopeType: string, t: Translate): string {
  return catalogLabel(t, 'platformSettings.levelName', scopeType) ?? humanizeToken(scopeType);
}

export function settingField(key: string, t: Translate): string {
  return catalogLabel(t, 'platformSettings.field', key) ?? humanizeToken(key);
}

export function settingPathLabel(path: SettingPath, t: Translate): string {
  return path.map((key) => settingField(key, t)).join(' · ');
}

/** Only a lower-case code such as `hold_at_branch` is reworded; free text, links and IDs stay as stored. */
export function settingValueText(value: string, t: Translate): string {
  return (
    catalogLabel(t, 'platformSettings.value', value) ??
    (/^[a-z]+(?:_[a-z]+)+$/.test(value) ? humanizeToken(value) : value)
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Every value in a setting, with the path to it. An empty object counts as a value. */
export function settingLeaves(value: unknown, path: string[] = []): SettingLeaf[] {
  if (isRecord(value) && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([key, child]) => settingLeaves(child, [...path, key]));
  }
  return [{ path, value }];
}

/** A copy of the setting with one value replaced; everything else is kept as it was. */
export function withSettingValue(root: unknown, path: SettingPath, next: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return next;
  const record = isRecord(root) ? root : {};
  return { ...record, [head]: withSettingValue(record[head], rest, next) };
}

export function settingCode(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? '';
}
