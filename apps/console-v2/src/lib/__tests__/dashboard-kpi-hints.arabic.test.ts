// dashboard-kpi-hints.arabic.test.ts: seed-mode dashboard KPI hints come from the English and Arabic
// catalogs, with numbers in the display language (#795). Sample data is synthetic.
import { afterEach, describe, expect, it } from 'vitest';
import { dashboardKpis } from '../data-source/insights';
import { fill, resolveIntlLocale } from '../i18n-catalog';
import ar from '../seed-raw/i18n/areas/ar/dashboard';
import en from '../seed-raw/i18n/areas/en/dashboard';

type Locale = 'en' | 'ar';
const HINTS = { ar: ar.dashboard.kpiHint, en: en.dashboard.kpiHint };

// Expected numbers come from Intl in the locale the app resolves, so the test does not pin ICU data.
const num = (locale: Locale, n: number, options?: Intl.NumberFormatOptions) =>
  new Intl.NumberFormat(resolveIntlLocale(locale), options).format(n);

async function hintsIn(locale: Locale): Promise<Record<string, string | undefined>> {
  localStorage.setItem('console-v2.locale', locale);
  return Object.fromEntries((await dashboardKpis()).map((card) => [card.key, card.delta]));
}

afterEach(() => {
  localStorage.removeItem('console-v2.locale');
});

describe.each<Locale>(['ar', 'en'])('seed dashboard KPI hints (%s)', (locale) => {
  it('fills each hint from the catalog with numbers formatted for the locale', async () => {
    const hints = HINTS[locale];
    expect(await hintsIn(locale)).toEqual({
      active_runs: fill(hints.activeRuns, { n: num(locale, 12, { signDisplay: 'exceptZero' }) }),
      stops: fill(hints.stops, { percent: num(locale, 0.94, { style: 'percent' }) }),
      at_risk: fill(hints.atRisk, { minutes: num(locale, 15, { style: 'unit', unit: 'minute', unitDisplay: 'narrow' }) }),
      failed: fill(hints.failed, { n: num(locale, 6) }),
      unassigned: fill(hints.unassigned, { n: num(locale, 4) }),
      avg_solve: fill(hints.avgSolve, { seconds: num(locale, 3.8, { style: 'unit', unit: 'second', unitDisplay: 'narrow' }) }),
    });
  });
});

describe('seed dashboard KPI hints', () => {
  it('shows no English words to Arabic users', async () => {
    for (const hint of Object.values(await hintsIn('ar'))) {
      expect(hint).toMatch(/[؀-ۿ]/);
      expect(hint).not.toMatch(/[A-Za-z]{2,}/);
    }
  });

  it('says each English hint in plain words', async () => {
    expect(Object.values(await hintsIn('en'))).toEqual(['+12 vs usual', '94% on time', '↑ in last 15m', '6 need a decision', '4 fit a partner', '95% under 3.8s']);
  });
});
