// field-text.tsx: how a stored value reads: names behind ids, words for statuses, dates in the tenant zone.
import type { ReactNode } from 'react';
import { useQueries } from '@tanstack/react-query';
import { Chip, type ChipKind } from '@/components/Chip';
import { getLookups, getReadRegistry } from '@/lib/api';
import { objectRecord } from '@/lib/data-source';
import { listRecords } from '@/lib/data-source/records';
import { calendarDateInstant } from '@/lib/date-input';
import { humanizeToken } from '@/lib/display-text';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { localizedLookupLabel } from '@/lib/lookup-label';
import { isStatusField, nameSource, type NameSource, type RecordField } from './model';

type Row = Record<string, unknown>;

export function rowName(source: NameSource, row: Row): string {
  for (const key of source.names) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Reads the names behind the ids these rows hold, one request per kind of record. */
function useNames(fields: RecordField[], rows: Row[]): (key: string, id: string) => string {
  const { hasCapability } = useIdentity();
  const registry = objectRecord(getReadRegistry());
  const wanted = new Map<string, { source: NameSource; ids: Set<string> }>();
  for (const field of fields) {
    const source = field.type === 'id' ? nameSource(field.key) : undefined;
    const entry = source && objectRecord(registry[source.resource]);
    if (
      !source ||
      !Object.hasOwn(registry, source.resource) ||
      !hasCapability(entry?.capability_read as string)
    )
      continue;
    const ids = wanted.get(source.resource)?.ids ?? new Set<string>();
    for (const row of rows)
      if (typeof row[field.key] === 'string' && row[field.key]) ids.add(row[field.key] as string);
    if (ids.size) wanted.set(source.resource, { source, ids });
  }
  const lookups = [...wanted.values()].map(({ source, ids }) => ({
    source,
    ids: [...ids].sort().slice(0, 200),
  }));
  const results = useQueries({
    queries: lookups.map(({ source, ids }) => ({
      queryKey: ['record_names', source.resource, ids] as const,
      queryFn: () =>
        listRecords(source.resource, { filters: [{ key: 'id', op: 'eq', value: ids }], limit: 200 }),
      staleTime: 60_000,
      // A name is a nicety: without it the row still says what kind of record it points at.
      retry: false,
    })),
  });
  const names = new Map<string, string>();
  results.forEach((result, index) => {
    const { source } = lookups[index]!;
    for (const row of result.data?.rows ?? [])
      names.set(`${source.resource}:${String(row.id)}`, rowName(source, row));
  });
  return (key, id) => names.get(`${nameSource(key)?.resource}:${id}`) ?? '';
}

export interface FieldText {
  text: (field: RecordField, row: Row) => string;
  node: (field: RecordField, row: Row) => ReactNode;
  word: (value: string, lookup?: string) => string;
}

export function useFieldText(fields: RecordField[], rows: Row[]): FieldText {
  const { t, locale, fmtDateTime, fmtNumber, fmtList, tCount } = useI18n();
  const name = useNames(fields, rows);
  const choice = (value: string, lookup?: string) =>
    lookup ? getLookups(lookup).find((row) => row.value === value) : undefined;
  const word = (value: string, lookup?: string) => {
    const row = choice(value, lookup);
    if (row && lookup) return localizedLookupLabel(lookup, row, locale);
    return t(`lookupLabel.${value.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, humanizeToken(value));
  };
  const text = (field: RecordField, row: Row): string => {
    const value = row[field.key];
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'boolean') return t(value ? 'platformRecords.yes' : 'platformRecords.no');
    if (Array.isArray(value)) {
      return value.every((entry) => typeof entry !== 'object')
        ? fmtList(value.map((entry) => word(String(entry), field.lookup)))
        : tCount('platformRecords.items', value.length);
    }
    if (typeof value === 'object') return t('platformRecords.hasData');
    const raw = String(value);
    if (field.type === 'id')
      return (
        name(field.key, raw) ||
        fill(t('platformRecords.unnamed'), {
          code: raw
            .replace(/[^a-z0-9]/gi, '')
            .slice(-4)
            .toUpperCase(),
        })
      );
    if (field.type === 'date' || field.type === 'datetime') {
      if (Number.isNaN(Date.parse(raw))) return raw;
      return field.type === 'date' || DATE_ONLY.test(raw)
        ? fmtDateTime(calendarDateInstant(raw), { year: 'numeric', month: 'short', day: 'numeric' })
        : fmtDateTime(raw);
    }
    if (typeof value === 'number') return fmtNumber(value);
    if (isStatusField(field)) return word(raw, field.lookup);
    // A stored code such as `return_to_origin` reads as words; a code people quote stays as it is.
    return /^[a-z]+(_[a-z0-9]+)+$/.test(raw) && !/(^|_)(code|key|slug|reference|identifier)$/.test(field.key)
      ? word(raw)
      : raw;
  };
  const node = (field: RecordField, row: Row): ReactNode => {
    const shown = text(field, row);
    if (shown !== '—' && isStatusField(field)) {
      return (
        <Chip
          label={shown}
          kind={(choice(String(row[field.key]), field.lookup)?.tone as ChipKind | undefined) ?? 'neutral'}
          size="xs"
        />
      );
    }
    return <bdi>{shown}</bdi>;
  };
  return { text, node, word };
}
