// _field-matches.ts: reads "their field to our field" pairs from every shape a mapping is stored in.

export interface FieldMatch extends Record<string, unknown> {
  id: string;
  /** Path in the sender's data. Empty when nothing fills the field. */
  source: string;
  /** Field in MasarX. Empty when the rule does not name one. */
  target: string;
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    const candidate: unknown = Array.isArray(value) ? value[0] : value;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

/** Returns an empty list for a body that only a person can read. */
export function readFieldMatches(body: Record<string, unknown> | null | undefined): FieldMatch[] {
  const list = [body?.fields, body?.rules].find(
    (value): value is unknown[] => Array.isArray(value) && value.length > 0,
  );
  if (list) {
    return list
      .filter((rule): rule is Record<string, unknown> => Boolean(rule) && typeof rule === 'object')
      .map((rule, index) => ({
        id: String(index),
        source: firstText(rule.source_path, rule.source_paths, rule.source_column, rule.source),
        target: firstText(rule.target_field, rule.target_path, rule.target),
      }))
      .filter((rule) => rule.source || rule.target);
  }
  const map = body?.field_mappings;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.entries(map).map(([target, raw]) => ({
    id: target,
    source: firstText(raw),
    target,
  }));
}
