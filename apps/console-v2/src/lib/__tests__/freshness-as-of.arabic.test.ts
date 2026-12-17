// freshness-as-of.arabic.test.ts: Console V2 Arabic freshness timestamps use "آخر تحديث {time}"
// rather than deadline wording "حتى {time}" (#2578).
import { describe, expect, it } from 'vitest';
import { fill, getConsoleCatalog, translateCatalog } from '../i18n-catalog';
import arDashboard from '../seed-raw/i18n/areas/ar/dashboard';
import arMarketplace from '../seed-raw/i18n/areas/ar/marketplace-geocoding';
import arShell from '../seed-raw/i18n/areas/ar/shell';
import enDashboard from '../seed-raw/i18n/areas/en/dashboard';
import enShell from '../seed-raw/i18n/areas/en/shell';

type Tree = { [key: string]: string | Tree };

const AR_AREAS = import.meta.glob<Tree>('../seed-raw/i18n/areas/ar/*.ts', {
  eager: true,
  import: 'default',
});

function flatten(tree: Tree, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.push([path, value]);
    else out.push(...flatten(value, path));
  }
  return out;
}

describe('Console V2 Arabic freshness asOf wording (#2578)', () => {
  it('uses "آخر تحديث {time}" for statusbar and dashboard freshness stamps', () => {
    expect(arShell.shell.status.asOf).toBe('آخر تحديث {time}');
    expect(arDashboard.dashboard.toolbar.asOf).toBe('آخر تحديث {time}');
    expect(arShell.shell.status.asOf).not.toContain('حتى');
    expect(arDashboard.dashboard.toolbar.asOf).not.toContain('حتى');

    expect(enShell.shell.status.asOf).toBe('as of {time}');
    expect(enDashboard.dashboard.toolbar.asOf).toBe('as of {time}');
  });

  it('fills formatted Arabic freshness timestamps via the assembled catalog', () => {
    const ar = getConsoleCatalog('ar');
    expect(fill(translateCatalog(ar, 'shell.status.asOf'), { time: '04:30:00 م' })).toBe(
      'آخر تحديث 04:30:00 م',
    );
    expect(fill(translateCatalog(ar, 'dashboard.toolbar.asOf'), { time: '04:30:00 م' })).toBe(
      'آخر تحديث 04:30:00 م',
    );
  });

  it('never uses deadline wording "حتى" for any asOf key across Arabic area catalogs', () => {
    const asOfEntries = Object.values(AR_AREAS)
      .flatMap((tree) => flatten(tree))
      .filter(([key]) => key.endsWith('.asOf'));

    expect(asOfEntries.map(([key]) => key)).toEqual(
      expect.arrayContaining(['shell.status.asOf', 'dashboard.toolbar.asOf']),
    );

    for (const [key, value] of asOfEntries) {
      expect(value, key).not.toContain('حتى');
      if (value.includes('{time}')) {
        expect(value, key).toBe('آخر تحديث {time}');
      }
    }

    // Genuine expiry labels stay untouched.
    expect(arMarketplace.marketplace.field.validUntil).toBe('صالح حتى');
  });
});
