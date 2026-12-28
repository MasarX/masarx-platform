// ErrorBoundary.tsx — React error boundary. Catches render-phase errors
// and renders a self-contained fallback that does not depend on context
// providers (so it still renders if e.g. the I18nProvider is what threw).
// Production wiring forwards to telemetry via reportError() — single source of
// truth, ensuring Sentry forwarding when VITE_SENTRY_DSN is set.
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useOptionalI18n } from '@/lib/i18n';
import { getConsoleCatalog, readConsoleLocale, translateCatalog, type Locale } from '@/lib/i18n-catalog';
import { reportError } from '@/lib/telemetry';

interface Props {
  children: ReactNode;
  fallback?: (error: Error, reset: () => void) => ReactNode;
  /** Runs when "Try again" is pressed, before the children render again. */
  onReset?: () => void;
}

interface State {
  error: Error | null;
}

const EMERGENCY_COPY: Record<
  Locale,
  { title: string; fallbackMessage: string; referenceLabel: string; tryAgain: string }
> = {
  en: {
    title: 'Something went wrong', // i18n-literal-ok: emergency fallback before catalog loads
    fallbackMessage: 'An unexpected error occurred. The team has been notified.', // i18n-literal-ok: emergency fallback before catalog loads
    referenceLabel: 'Reference:', // i18n-literal-ok: emergency fallback before catalog loads
    tryAgain: 'Try again',
  },
  ar: {
    title: 'حدث خطأ غير متوقع',
    fallbackMessage: 'حدث خطأ غير متوقع. تم إشعار الفريق المختص.',
    referenceLabel: 'الرقم المرجعي:',
    tryAgain: 'حاول مرة أخرى',
  },
};

const SAFE_ERROR_REF_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9][A-Za-z0-9_.-]{5,35})$/i;

export function extractSafeErrorReference(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as Record<string, unknown>;
  for (const key of ['correlation_id', 'request_id', 'trace_id', 'digest']) {
    const raw = typeof record[key] === 'string' ? record[key].trim() : '';
    if (!raw) continue;
    if (SAFE_ERROR_REF_RE.test(raw)) return raw;
    const uuidMatch = raw.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
    if (uuidMatch) return uuidMatch[0];
  }
  return null;
}

function ErrorBoundaryFallback({ error, onReset }: { error: Error; onReset: () => void }) {
  const i18n = useOptionalI18n();
  const locale: Locale = i18n?.locale ?? readConsoleLocale();
  const dir = i18n?.dir ?? (locale === 'ar' ? 'rtl' : 'ltr');
  const emergency = EMERGENCY_COPY[locale];
  const loadedCatalog = getConsoleCatalog(locale);
  const t = i18n
    ? i18n.t
    : (path: string, fallback: string) =>
        loadedCatalog ? translateCatalog(loadedCatalog, path, fallback) : fallback;
  const reference = extractSafeErrorReference(error);

  return (
    <div
      role="alert"
      dir={dir}
      lang={locale}
      className="state state--error"
      style={{ padding: '24px', maxWidth: '480px', margin: '40px auto' }}
    >
      <h3 className="state__title">
        {t('componentsRemaining.errorBoundary.title', emergency.title)}
      </h3>
      <p className="state__hint">
        {t('componentsRemaining.errorBoundary.fallbackMessage', emergency.fallbackMessage)}
      </p>
      {reference ? (
        <p className="state__hint">
          {t('componentsRemaining.errorBoundary.referenceLabel', emergency.referenceLabel)}{' '}
          <bdi>{reference}</bdi>
        </p>
      ) : null}
      <button type="button" className="btn btn--primary" onClick={onReset}>
        {t('componentsRemaining.errorBoundary.tryAgain', emergency.tryAgain)}
      </button>
    </div>
  );
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportError(error, { context: 'ErrorBoundary', component_stack: info.componentStack });
  }

  reset = () => {
    this.props.onReset?.();
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      if (this.props.fallback) return this.props.fallback(this.state.error, this.reset);
      return <ErrorBoundaryFallback error={this.state.error} onReset={this.reset} />;
    }
    return this.props.children;
  }
}
