// One shared "N items / N details" payload count (#1270): the CLDR plural category comes from the
// active locale, so Arabic one and two name the count in the noun ("عنصر واحد", "عنصران") and carry
// no numeral, and no Console V2 module keeps its own one/other copy of the formatter.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider, resolveIntlLocale, useI18n } from '../i18n';
import { formatPayloadCount } from '../payload-count';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const HELPER = 'lib/payload-count.ts';

function tCountFor(locale: 'en' | 'ar') {
  localStorage.setItem('console-v2.locale', locale);
  return renderHook(() => useI18n().tCount, { wrapper: I18nProvider }).result.current;
}

const list = (n: number) => Array.from({ length: n }, (_, i) => i);
const record = (n: number) => Object.fromEntries(list(n).map((i) => [`field_${i}`, i]));

afterEach(() => {
  localStorage.removeItem('console-v2.locale');
});

describe('formatPayloadCount', () => {
  it('reads English one and other for items and details', () => {
    const tCount = tCountFor('en');
    expect([1, 2].map((n) => formatPayloadCount(list(n), tCount))).toEqual(['1 item', '2 items']);
    expect([1, 2].map((n) => formatPayloadCount(record(n), tCount))).toEqual(['1 detail', '2 details']);
  });

  it('reads every Arabic plural category for items and details', () => {
    const tCount = tCountFor('ar');
    const num = (n: number) => new Intl.NumberFormat(resolveIntlLocale('ar')).format(n);
    const counts = [0, 1, 2, 3, 11, 100];
    expect(counts.map((n) => formatPayloadCount(list(n), tCount))).toEqual([
      `${num(0)} عناصر`, 'عنصر واحد', 'عنصران', `${num(3)} عناصر`, `${num(11)} عنصرًا`, `${num(100)} عنصر`,
    ]);
    expect(counts.map((n) => formatPayloadCount(record(n), tCount))).toEqual([
      `${num(0)} تفاصيل`, 'تفصيل واحد', 'تفصيلان', `${num(3)} تفاصيل`, `${num(11)} تفصيلًا`, `${num(100)} تفصيل`,
    ]);
  });
});

// The copied formatter's shape: an array branch that fills a count template itself.
const COPIED_ARRAY_COUNT = /Array\.isArray\((\w+)\)\)\s*(?:\{\s*)?(?:return|\w+\s*=)\s*fill\(/g;

function copiesIn(source: string): number[] {
  return [...source.matchAll(COPIED_ARRAY_COUNT)].map((match) => source.slice(0, match.index).split('\n').length);
}

describe('payload count source guard', () => {
  it('detects each shape the copies took', () => {
    expect(copiesIn("if (Array.isArray(value)) return fill(t(value.length === 1 ? 'a.itemOne' : 'a.itemOther'), { n: value.length });")).toEqual([1]);
    expect(copiesIn("if (Array.isArray(value)) {\n  return fill(t('a.items'), { n: value.length });\n}")).toEqual([1]);
    expect(copiesIn("else if (Array.isArray(raw)) display = fill(t('a.items'), { n: raw.length });")).toEqual([1]);
    expect(copiesIn("if (typeof value === 'object') return formatPayloadCount(value, tCount);")).toEqual([]);
  });

  it('keeps one payload count formatter in Console V2', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .map((file) => file.replace(/\\/g, '/'))
      .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.(ts|tsx)$/.test(file) && !file.startsWith('test/'));
    const offenders = files.flatMap((file) => {
      const source = readFileSync(resolve(SRC, file), 'utf8');
      const copies = copiesIn(source).map((line) => `${file}:${line}`);
      const directKeys = file !== HELPER && source.includes("'common.payloadCount.") ? [`${file}: reads common.payloadCount directly`] : [];
      return [...copies, ...directKeys];
    });
    expect(offenders).toEqual([]);
  });
});
