// RouteError.tsx - router default error view, localized from the EN/AR catalogs.
import { useEffect } from 'react';
import { StateView } from '@/components/StateView';
import { Button } from '@/components/Button';
import { extractSafeErrorReference } from '@/components/ErrorBoundary';
import { useOptionalI18n } from '@/lib/i18n';
import { getConsoleCatalog, readConsoleLocale, translateCatalog, type Locale } from '@/lib/i18n-catalog';
import { reportError } from '@/lib/telemetry';

const reportedRouteErrors = new WeakSet<object>();

const ROUTE_EMERGENCY_COPY: Record<
  Locale,
  { title: string; hint: string; referenceLabel: string; retry: string }
> = {
  en: {
    title: 'This page failed to load', // i18n-literal-ok: emergency fallback before catalog loads
    hint: 'An error occurred rendering this route.', // i18n-literal-ok: emergency fallback before catalog loads
    referenceLabel: 'Reference:', // i18n-literal-ok: emergency fallback before catalog loads
    retry: 'Try again',
  },
  ar: {
    title: 'تعذّر تحميل هذه الصفحة',
    hint: 'حدث خطأ أثناء عرض هذا المسار.',
    referenceLabel: 'الرقم المرجعي:',
    retry: 'إعادة المحاولة',
  },
};

export function RouteError({ error, reset }: { error: unknown; reset: () => void }) {
  const i18n = useOptionalI18n();
  const locale: Locale = i18n?.locale ?? readConsoleLocale();
  const dir = i18n?.dir ?? (locale === 'ar' ? 'rtl' : 'ltr');
  const emergency = ROUTE_EMERGENCY_COPY[locale];
  const loadedCatalog = getConsoleCatalog(locale);
  const t = i18n
    ? i18n.t
    : (path: string, fallback: string) =>
        loadedCatalog ? translateCatalog(loadedCatalog, path, fallback) : fallback;

  useEffect(() => {
    if (!error) return;
    if (typeof error === 'object') {
      if (reportedRouteErrors.has(error)) return;
      reportedRouteErrors.add(error);
    }
    reportError(error instanceof Error ? error : new Error('Route error'), {
      context: 'RouteError',
    });
  }, [error]);

  const reference = extractSafeErrorReference(error);
  const titleText = t('route.errorTitle', emergency.title);
  const hintText = t('route.errorHint', emergency.hint);
  const referenceLabel = t('componentsRemaining.errorBoundary.referenceLabel', emergency.referenceLabel);
  const retryLabel = t('common.retry', emergency.retry);

  if (!i18n) {
    return (
      <div className="page" dir={dir} lang={locale} style={{ padding: '24px' }}>
        <div role="alert" className="state state--error">
          <h3 className="state__title">{titleText}</h3>
          <p className="state__hint">
            {reference ? (
              <>
                {hintText} {referenceLabel} <bdi>{reference}</bdi>
              </>
            ) : (
              hintText
            )}
          </p>
          <button type="button" className="btn btn--primary" onClick={reset}>
            {retryLabel}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="page" dir={dir} lang={locale} style={{ padding: '24px' }}>
      <StateView
        kind="error"
        title={titleText}
        hint={
          reference ? (
            <>
              {hintText} {referenceLabel} <bdi>{reference}</bdi>
            </>
          ) : (
            hintText
          )
        }
        action={<Button label={retryLabel} iconName="refresh" kind="primary" onClick={reset} />}
      />
    </div>
  );
}
