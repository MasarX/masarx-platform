// i18n.tsx — EN + AR with RTL logic flip. Uses dot-paths into the catalog;
// missing keys return the path so they're easy to spot in screenshots.
import { Fragment, createContext, startTransition, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { formatRelativeTime } from '@masarx/config/relative-time';
import { formatList, joinFields } from '@masarx/config/list-format';
import { formatDateTimeRange } from '@masarx/ui/pickup-operations-utils';
import { useIdentity } from './identity';
import { useMyTimeZone } from './my-time-zone';
import { useResolveSettings } from './queries';
import { reportError } from './telemetry';
import { englishT, fill, getConsoleCatalog, loadConsoleCatalog, readConsoleLocale, resolveIntlLocale, translateCatalog, type Locale, type Translate } from './i18n-catalog';

export { englishT, fill, resolveIntlLocale, type Translate } from './i18n-catalog';

/** Like `fill`, but each value stays a node, so callers can isolate data such as IDs and emails in `<bdi>`. */
export function fillNodes(template: string, values: Record<string, ReactNode>): ReactNode[] {
  return template.split(/\{(\w+)\}/).map((part, index) =>
    index % 2 === 0 ? part : <Fragment key={index}>{part in values ? values[part] : `{${part}}`}</Fragment>,
  );
}

/** Formats a visible list in the app locale; helpers take it as a required argument so no call can fall back to English. */
export type FmtList = (items: readonly string[]) => string;

interface I18nCtx {
  locale: Locale;
  dir: 'ltr' | 'rtl';
  setLocale: (l: Locale) => void;
  toggleLocale: () => void;
  t: Translate;
  /**
   * IANA zone of the organization: typed times, business days, cut-offs and periods. See TenantTimeZoneSync.
   * Forms that take a time show `OrganizationTimeNote` next to it.
   */
  timeZone: string;
  /** IANA zone the person reads times in: their own choice, else the organization's. For display only. */
  displayTimeZone: string;
  /**
   * Date and time in the app locale; `fields` replaces the default date and time fields. Anything with a clock time
   * is in the person's zone. A date alone is a day of the organization, so days and periods never shift.
   * `fields.timeZone` wins, for a time shown next to a typed one.
   */
  fmtDateTime: (iso: string | number | Date, fields?: Intl.DateTimeFormatOptions) => string;
  /** Clock time (hours, minutes, seconds) in the app locale; `fields` replaces the default time fields. */
  fmtTime: (iso: string | number | Date, fields?: Intl.DateTimeFormatOptions) => string;
  /** Stop window in the app locale and display zone. */
  fmtTimeRange: (start?: string | null, end?: string | null) => string;
  fmtCurrency: (amount: number, currency?: string) => string;
  fmtNumber: (n: number, opts?: Intl.NumberFormatOptions) => string;
  tCount: (path: string, count: number) => string;
  /** Time since an instant through the shared rule (#1453): now, minutes, hours or days in the app locale; a date from 7 days on. */
  fmtRelative: (iso: string | number | Date | null | undefined, now?: number) => string;
  /** A visible list in the app locale ("a, b, c"; Arabic uses "،" and "و"). */
  fmtList: FmtList;
}

// Organization zone, decided here only: the tenant's `tenant_default_timezone.iana`
// once identity has loaded (TenantTimeZoneSync), else the user's own zone below.
export const DISPLAY_TIME_ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone;

// Field sets for fmtDateTime/fmtTime that keep the English shapes of the browser's
// toLocaleString() and toLocaleTimeString([], { hour, minute }).
export const NUMERIC_DATE_TIME: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' };
export const HOUR_MINUTE: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };

/** True for a zone name Intl accepts; a bad settings row must not break date display. */
export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || !zone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

const Ctx = createContext<I18nCtx | null>(null);
const TimeZonesCtx = createContext<{ setTenant: (zone: string | null) => void; setPersonal: (zone: string | null) => void } | null>(null);

// Render never suspends: the entry point loads the first catalog before mounting
// and setLocale loads the next one before switching. Suspending here varied the
// hook order between renders, and use() stops act() from flushing effects in tests.
export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(readConsoleLocale);
  const catalog = getConsoleCatalog(locale);
  // The language the latest switch asked for; an older load that settles later is ignored.
  const requested = useRef<Locale | null>(null);
  const dir = locale === 'ar' ? 'rtl' : 'ltr';
  const intlLocale = useMemo(() => resolveIntlLocale(locale), [locale]);
  const [tenantTimeZone, setTenantTimeZone] = useState<string | null>(null);
  const [personalTimeZone, setPersonalTimeZone] = useState<string | null>(null);
  const timeZone = tenantTimeZone ?? DISPLAY_TIME_ZONE;
  const displayTimeZone = personalTimeZone ?? timeZone;
  const setTimeZones = useMemo(() => ({ setTenant: setTenantTimeZone, setPersonal: setPersonalTimeZone }), []);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = dir;
    localStorage.setItem('console-v2.locale', locale);
  }, [locale, dir]);

  const t = useCallback(
    (path: string, fallback?: string) => translateCatalog(catalog, path, fallback),
    [catalog]
  );

  const fmtDateTime = useCallback(
    (iso: string | number | Date, fields?: Intl.DateTimeFormatOptions) => {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '—';
      const hasClock = !fields || Boolean(fields.hour || fields.minute || fields.second || fields.timeStyle);
      const dateOnly = typeof iso === 'string' && CALENDAR_DATE.test(iso);
      return new Intl.DateTimeFormat(intlLocale, {
        ...(fields ?? { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }),
        timeZone: fields?.timeZone ?? (hasClock && !dateOnly ? displayTimeZone : timeZone),
      }).format(d);
    },
    [intlLocale, timeZone, displayTimeZone]
  );
  const fmtTime = useCallback(
    (iso: string | number | Date, fields?: Intl.DateTimeFormatOptions) => {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '—';
      return new Intl.DateTimeFormat(intlLocale, {
        ...(fields ?? { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        timeZone: fields?.timeZone ?? displayTimeZone,
      }).format(d);
    },
    [intlLocale, displayTimeZone]
  );
  const fmtTimeRange = useCallback(
    (start?: string | null, end?: string | null) =>
      formatDateTimeRange(start, end, intlLocale, displayTimeZone, HOUR_MINUTE) ?? '—',
    [intlLocale, displayTimeZone]
  );
  const fmtCurrency = useCallback(
    (amount: number, currency?: string) => {
      const numericAmount = Number.isFinite(amount) ? amount : 0;
      const hasMinorUnits = Math.abs(numericAmount % 1) > 0.000001;
      const fractionDigits = hasMinorUnits ? 2 : 0;
      // AGENTS.md §2 (W30/G1): no inline ISO-code fallback. When the
      // caller passes empty/undefined currency (canonical row not seeded
      // OR row-level field missing), render the amount as a plain number
      // without an ISO suffix — visible to operators as a bare value
      // rather than a silent locale default.
      if (!currency) {
        return new Intl.NumberFormat(intlLocale, {
          minimumFractionDigits: fractionDigits,
          maximumFractionDigits: fractionDigits,
        }).format(numericAmount);
      }
      return new Intl.NumberFormat(intlLocale, {
        style: 'currency',
        currency,
        minimumFractionDigits: fractionDigits,
        maximumFractionDigits: fractionDigits,
      }).format(numericAmount);
    },
    [intlLocale]
  );
  const fmtNumber = useCallback(
    (n: number, opts?: Intl.NumberFormatOptions) => new Intl.NumberFormat(intlLocale, opts).format(n),
    [intlLocale]
  );

  const tCount = useCallback(
    (path: string, count: number) => {
      const category = new Intl.PluralRules(intlLocale).select(count);
      return fill(t(`${path}.${category}`, t(`${path}.other`)), { count: fmtNumber(count) });
    },
    [intlLocale, t, fmtNumber]
  );
  const fmtRelative = useCallback(
    (iso: string | number | Date | null | undefined, now = Date.now()) => {
      if (iso == null || iso === '') return '—';
      return formatRelativeTime(new Date(iso).getTime(), now, intlLocale, timeZone) ?? '—';
    },
    [intlLocale, timeZone]
  );

  const fmtList = useCallback((items: readonly string[]) => formatList(items, intlLocale), [intlLocale]);

  // Keeps the current language on screen until the next catalog has loaded.
  const setLocale = useCallback((next: Locale) => {
    requested.current = next;
    const apply = () => {
      if (requested.current !== next) return;
      // Data adapters read the stored locale while the new language renders.
      localStorage.setItem('console-v2.locale', next);
      startTransition(() => setLocaleState(next));
    };
    if (getConsoleCatalog(next)) {
      apply();
      return;
    }
    loadConsoleCatalog(next).then(apply, (error: unknown) => {
      if (requested.current === next) requested.current = null;
      reportError(error instanceof Error ? error : new Error(String(error)), { locale: next });
    });
  }, []);

  const value = useMemo<I18nCtx>(
    () => ({
      locale,
      dir,
      setLocale,
      toggleLocale: () => setLocale((requested.current ?? locale) === 'en' ? 'ar' : 'en'),
      t,
      timeZone,
      displayTimeZone,
      fmtDateTime,
      fmtTime,
      fmtTimeRange,
      fmtCurrency,
      fmtNumber,
      fmtRelative,
      fmtList,
      tCount,
    }),
    [locale, dir, setLocale, t, timeZone, displayTimeZone, fmtDateTime, fmtTime, fmtTimeRange, fmtCurrency, fmtNumber, fmtRelative, fmtList, tCount]
  );

  // After every hook, so the hook order is the same on every render.
  if (!catalog) throw new Error(`Console catalog "${locale}" is not loaded; await loadConsoleCatalog("${locale}") before rendering I18nProvider`);
  return (
    <Ctx.Provider value={value}>
      <TimeZonesCtx.Provider value={setTimeZones}>
        <NextIntlClientProvider locale={locale}>{children}</NextIntlClientProvider>
      </TimeZonesCtx.Provider>
    </Ctx.Provider>
  );
}

export function useI18n() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useI18n outside I18nProvider');
  return ctx;
}

export function useOptionalI18n(): I18nCtx | null {
  return useContext(Ctx);
}

/** Shared components use the active locale or the preloaded English catalog. */
export function useT(): I18nCtx['t'] {
  return useContext(Ctx)?.t ?? englishT;
}

const englishNumber: I18nCtx['fmtNumber'] = (n, opts) => new Intl.NumberFormat('en', opts).format(n);

/** English pluralized count lookup for helpers outside a provider, like `englishT`. */
export const englishTCount: I18nCtx['tCount'] = (path, count) => {
  const category = new Intl.PluralRules('en').select(count);
  return fill(englishT(`${path}.${category}`, englishT(`${path}.other`)), {
    count: englishNumber(count),
  });
};

/** Number formatter that goes with `useT`. */
export function useFmtNumber(): I18nCtx['fmtNumber'] {
  return useContext(Ctx)?.fmtNumber ?? englishNumber;
}

/** Pluralized count helper that goes with `useT`. */
export function useTCount(): I18nCtx['tCount'] {
  return useContext(Ctx)?.tCount ?? englishTCount;
}

const englishTime: I18nCtx['fmtTime'] = (iso, fields) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en', {
    ...(fields ?? { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    timeZone: DISPLAY_TIME_ZONE,
  }).format(d);
};

/** Clock-time formatter that goes with `useT`. */
export function useFmtTime(): I18nCtx['fmtTime'] {
  return useContext(Ctx)?.fmtTime ?? englishTime;
}

/** The zone that goes with `useFmtTime`, for grouping times by the day they are shown on. */
export function useDisplayTimeZone(): string {
  return useContext(Ctx)?.displayTimeZone ?? DISPLAY_TIME_ZONE;
}

/** English list for callers outside a component or provider, like `englishT`. */
export const englishFmtList: I18nCtx['fmtList'] = (items) => formatList(items, 'en');

/** The list formatter that goes with `useT`. */
export function useFmtList(): I18nCtx['fmtList'] {
  return useContext(Ctx)?.fmtList ?? englishFmtList;
}

/** Joins distinct fields of one record, such as "engine / router", in the active locale (see joinFields). */
export function useFmtFields(): (fields: readonly string[], separator: string) => string {
  const locale = useContext(Ctx)?.locale ?? 'en';
  return useCallback((fields: readonly string[], separator: string) => joinFields(fields, separator, locale), [locale]);
}

/**
 * Mount inside IdentityProvider. Once identity has loaded, resolves the active
 * tenant's `tenant_default_timezone` as the organization zone, and the person's own
 * choice as the display zone. A missing or invalid organization row, or signing out,
 * falls back to DISPLAY_TIME_ZONE; a missing or invalid choice follows the organization.
 */
export function TenantTimeZoneSync() {
  const zones = useContext(TimeZonesCtx);
  const { isAuthenticated, scope, currentTenantId } = useIdentity();
  const tenantId = scope.tenant?.id ?? currentTenantId() ?? null;
  const settingsScope = useMemo(() => (tenantId ? { organization_id: tenantId } : undefined), [tenantId]);
  const policy = useResolveSettings('tenant_default_timezone', settingsScope, { enabled: isAuthenticated });
  const iana = isAuthenticated ? (policy.data?.value as { iana?: unknown } | undefined)?.iana : undefined;
  useEffect(() => {
    zones?.setTenant(isValidTimeZone(iana) ? iana : null);
  }, [iana, zones]);
  const own = useMyTimeZone(isAuthenticated).data;
  const personal = isAuthenticated && isValidTimeZone(own) ? own : null;
  useEffect(() => {
    zones?.setPersonal(personal);
  }, [personal, zones]);
  return null;
}
