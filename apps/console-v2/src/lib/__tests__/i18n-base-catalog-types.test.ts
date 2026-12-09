// Base EN/AR catalog typing contract (#660): no @ts-expect-error suppressions in the live loader,
// matching runtime key trees, and compile-time rejection of malformed Arabic catalogs.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogShape } from '../i18n-catalog';
import { ar } from '../seed-raw/i18n/ar';
import { en } from '../seed-raw/i18n/en';

const LIB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function flatten(node: Record<string, unknown>, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.set(path, value);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [inner, text] of flatten(value as Record<string, unknown>, path)) {
        out.set(inner, text);
      }
    } else {
      throw new Error(`Unexpected non-string i18n value at ${path}`);
    }
  }
  return out;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

// Compile-time checks only (never called at runtime): `tsc` proves `CatalogShape<typeof en>`
// accepts `ar` and rejects missing keys, extra keys, and wrong value types.
function verifyCatalogShapeContract(): CatalogShape<typeof en>[] {
  const valid: CatalogShape<typeof en> = ar;
  const missingKey: CatalogShape<typeof en> = {
    ...ar,
    // @ts-expect-error missing required nested key must fail CatalogShape<typeof en>
    evidence: { label: 'الإثبات' },
  };
  const extraKey: CatalogShape<typeof en> = {
    ...ar,
    evidence: {
      label: 'الإثبات',
      expand: 'توسيع سجل القرارات',
      // @ts-expect-error extra key absent from en must fail CatalogShape<typeof en>
      unexpected: 'زائد',
    },
  };
  const wrongPrimitiveType: CatalogShape<typeof en> = {
    ...ar,
    evidence: {
      ...ar.evidence,
      // @ts-expect-error non-string leaf value must fail CatalogShape<typeof en>
      label: 42,
    },
  };
  const objectForString: CatalogShape<typeof en> = {
    ...ar,
    evidence: {
      ...ar.evidence,
      // @ts-expect-error nested object where string is expected must fail CatalogShape<typeof en>
      label: { nested: 'غير صالح' },
    },
  };
  const stringForObject: CatalogShape<typeof en> = {
    ...ar,
    // @ts-expect-error string where nested section is expected must fail CatalogShape<typeof en>
    evidence: 'غير صالح',
  };
  return [valid, missingKey, extraKey, wrongPrimitiveType, objectForString, stringForObject];
}

describe('i18n base catalog typing (#660)', () => {
  it('keeps i18n.tsx and i18n-catalog.ts free of @ts-expect-error suppressions', () => {
    for (const file of ['i18n.tsx', 'i18n-catalog.ts']) {
      const source = readFileSync(resolve(LIB_DIR, file), 'utf8');
      expect(source, `${file} must not suppress catalog typing`).not.toContain('@ts-expect-error');
    }
  });

  it('loads typed en and ar base catalogs with matching key trees and placeholders', async () => {
    const enEntries = flatten(en);
    const arEntries = flatten(ar);
    expect(enEntries.size).toBeGreaterThan(0);
    expect([...arEntries.keys()].sort()).toEqual([...enEntries.keys()].sort());

    for (const [key, englishText] of enEntries) {
      const arabicText = arEntries.get(key);
      expect(typeof arabicText, `${key} should map to a string`).toBe('string');
      const expectedPlaceholders = placeholders(englishText);
      expect(placeholders(arabicText ?? ''), `${key} placeholders`).toEqual(expectedPlaceholders);
      if (englishText) {
        expect(arabicText, `${key} should be non-empty in Arabic`).toBeTruthy();
      }
    }

    vi.resetModules();
    const { loadConsoleCatalog } = await import('../i18n-catalog');
    const [loadedEn, loadedAr] = await Promise.all([loadConsoleCatalog('en'), loadConsoleCatalog('ar')]);
    expect((loadedEn.app as Record<string, unknown>).skip).toBe(en.app.skip);
    expect((loadedAr.app as Record<string, unknown>).skip).toBe(ar.app.skip);
    expect(typeof verifyCatalogShapeContract).toBe('function');
  });
});
