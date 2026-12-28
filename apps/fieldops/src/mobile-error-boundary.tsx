import * as React from "react";
<<<<<<< ours
import { getFieldOpsStrings, getStrings, resolveLocaleCode, type LocaleCode } from "./i18n";
||||||| base
=======
import { getFieldOpsStrings, resolveLocaleCode, type LocaleCode } from "./i18n";
>>>>>>> theirs
import { logDebugFailure } from "./mobile-debug";

export type ErrorCategory = "offline" | "permission" | "server" | "unknown";

export function resolveActiveErrorBoundaryLocale(
  preferredLocale?: LocaleCode | string | null,
  isNativeRtl?: boolean
): LocaleCode {
  if (preferredLocale === "ar" || preferredLocale === "en") return preferredLocale;
  const doc = (globalThis as { document?: { documentElement?: { lang?: string; dir?: string } } })
    .document?.documentElement;
  if (doc?.dir?.trim().toLowerCase() === "rtl") return "ar";
  if (doc?.lang?.trim()) return resolveLocaleCode(doc.lang);
  if (isNativeRtl) return "ar";
  return resolveLocaleCode(preferredLocale);
}

export function resolveMobileErrorFallbackCopy(
  category: ErrorCategory,
  preferredLocale?: LocaleCode | string | null,
  isNativeRtl?: boolean
) {
  const locale = resolveActiveErrorBoundaryLocale(preferredLocale, isNativeRtl);
  const strings = getFieldOpsStrings(locale).errorBoundary;
  const title =
    category === "offline" || category === "permission" || category === "server"
      ? strings[category].title
      : strings.unknown.title;
  const body =
    category === "offline"
      ? strings.offline.recoveryHint
      : category === "permission" || category === "server"
        ? strings[category].body
        : strings.unknown.body;
  return {
    locale,
    isRtl: locale === "ar",
    title,
    body,
    tryAgain: strings.tryAgain,
  };
}

export function resolveActiveErrorBoundaryLocale(
  preferredLocale?: LocaleCode | string | null,
  isNativeRtl?: boolean
): LocaleCode {
  if (preferredLocale === "ar" || preferredLocale === "en") return preferredLocale;
  const doc = (globalThis as { document?: { documentElement?: { lang?: string; dir?: string } } })
    .document?.documentElement;
  if (doc?.dir?.trim().toLowerCase() === "rtl") return "ar";
  if (doc?.lang?.trim()) return resolveLocaleCode(doc.lang);
  if (isNativeRtl) return "ar";
  return resolveLocaleCode(preferredLocale);
}

export function resolveMobileErrorFallbackCopy(
  category: ErrorCategory,
  preferredLocale?: LocaleCode | string | null,
  isNativeRtl?: boolean
) {
  const locale = resolveActiveErrorBoundaryLocale(preferredLocale, isNativeRtl);
  const strings = getFieldOpsStrings(locale).errorBoundary;
  const title =
    category === "offline" || category === "permission" || category === "server"
      ? strings[category].title
      : strings.unknown.title;
  const body =
    category === "offline"
      ? strings.offline.recoveryHint
      : category === "permission" || category === "server"
        ? strings[category].body
        : strings.unknown.body;
  return {
    locale,
    isRtl: locale === "ar",
    title,
    body,
    tryAgain: strings.tryAgain,
  };
}

export function classifyError(error: unknown): ErrorCategory {
  const rawMessage = error instanceof Error ? error.message : error;
  if (typeof rawMessage !== "string") return "unknown";
  const message = rawMessage.toLowerCase();
  if (/network|offline|fetch failed/.test(message)) return "offline";
  if (/permission|denied|unauthorized/.test(message)) return "permission";
  if (/\b5\d\d\b|server/.test(message)) return "server";
  return "unknown";
}

export function resolveErrorBoundaryCopy(category: ErrorCategory, locale?: string) {
  const strings = getStrings(resolveLocaleCode(locale)).errorBoundary;
  if (category === "offline") {
    return {
      title: strings.offline.title,
      body: strings.offline.recoveryHint,
      tryAgain: strings.tryAgain,
    };
  }
  if (category === "permission") {
    return {
      title: strings.permission.title,
      body: strings.permission.body,
      tryAgain: strings.tryAgain,
    };
  }
  if (category === "server") {
    return {
      title: strings.server.title,
      body: strings.server.body,
      tryAgain: strings.tryAgain,
    };
  }
  return {
    title: strings.unknown.title,
    body: strings.unknown.body,
    tryAgain: strings.tryAgain,
  };
}

type MobileErrorBoundaryFallback =
  | React.ReactNode
  | ((params: { retry: () => void; category: ErrorCategory }) => React.ReactNode);

type MobileErrorBoundaryProps = {
  children: React.ReactNode;
  fallback?: MobileErrorBoundaryFallback;
  locale?: string;
  /** Optional crash-reporting hook called when a child render error is caught. */
  onError?: (error: unknown, info: React.ErrorInfo, category: ErrorCategory) => void;
  /** Changing this value clears a caught error when navigating to another screen. */
  resetKey?: unknown;
};

type MobileErrorBoundaryState = {
  hasError: boolean;
  category?: ErrorCategory;
};

export class MobileErrorBoundary extends React.Component<
  MobileErrorBoundaryProps,
  MobileErrorBoundaryState
> {
  state: MobileErrorBoundaryState = { hasError: false, category: "unknown" };

  private handleRetry = () => {
    this.setState({ hasError: false, category: "unknown" });
  };

  static getDerivedStateFromError(error: unknown): MobileErrorBoundaryState {
    return { hasError: true, category: classifyError(error) };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo) {
    const category = this.state.category ?? classifyError(error);
    this.props.onError?.(error, info, category);
    logDebugFailure(
      "react_render_error",
      {
        error,
        componentStack: info?.componentStack ?? null,
      },
      "fieldops:crash"
    );
  }

  componentDidUpdate(prevProps: MobileErrorBoundaryProps) {
    if (
      this.state.hasError &&
      this.props.resetKey !== undefined &&
      !Object.is(prevProps.resetKey, this.props.resetKey)
    ) {
      this.setState({ hasError: false, category: "unknown" });
    }
  }

  render() {
    if (this.state.hasError) {
      const category = this.state.category ?? "unknown";
      const fallback = this.props.fallback;
      if (typeof fallback === "function") {
        return fallback({ retry: this.handleRetry, category });
      }
      if (fallback !== undefined) {
        return fallback;
      }
      const locale = resolveLocaleCode(this.props.locale);
      const copy = resolveErrorBoundaryCopy(category, locale);
      return React.createElement(
        "div",
        {
          role: "alert",
          dir: locale === "ar" ? "rtl" : "ltr",
          lang: locale,
          "data-testid": "mobile-error-boundary-default",
        },
        React.createElement("p", null, copy.title),
        React.createElement("p", null, copy.body),
        React.createElement(
          "button",
          { type: "button", onClick: this.handleRetry, "data-testid": "mobile-error-boundary-retry" },
          copy.tryAgain
        )
      );
    }
    return this.props.children;
  }
}
