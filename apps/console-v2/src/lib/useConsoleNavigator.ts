import { useCallback } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  consoleTargetHref,
  resolveLegacyHashNavigation,
  type ConsoleNavigationTarget,
} from './legacy-hash-navigation';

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
        window.location.assign(href);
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
