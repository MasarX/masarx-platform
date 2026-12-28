import { useCallback } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  consoleTargetHref,
  resolveLegacyHashNavigation,
  type ConsoleNavigationTarget,
} from './legacy-hash-navigation';
import { normalizeSafeSameOriginHref } from './safe-url';

function applyBrowserHistoryTarget(target: ConsoleNavigationTarget) {
  window.history.pushState(null, '', consoleTargetHref(target));
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function useConsoleNavigator() {
  const navigate = useNavigate();

  return useCallback(
    (href: string) => {
      const target = resolveLegacyHashNavigation(href);
      if (!target) {
        const safeFallback = normalizeSafeSameOriginHref(href);
        if (safeFallback) window.location.assign(safeFallback);
        return;
      }

      try {
        const result = navigate(target as never);
        void Promise.resolve(result).catch(() => applyBrowserHistoryTarget(target));
      } catch {
        applyBrowserHistoryTarget(target);
      }
    },
    [navigate],
  );
}
