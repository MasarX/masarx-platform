// Narrowing helpers for the loose records the marketplace functions return.
export type Rec = Record<string, unknown>;

export const rec = (value: unknown): Rec =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : {};
export const recs = (value: unknown): Rec[] =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is Rec => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry),
      )
    : [];
export const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
