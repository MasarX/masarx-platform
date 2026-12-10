"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  OnboardingChecklist,
  type OnboardingStep,
} from "../../../../packages/ui/src/onboarding/onboarding-checklist";
import type { ResolvedOnboardingStep } from "../../../../packages/ui/src/onboarding/onboarding-steps";

const STORAGE_KEY = "masarx_onboarding_dismissed";
const useBrowserLayoutEffect =
  typeof window === "undefined" ? React.useEffect : React.useLayoutEffect;

type OnboardingBannerProps = {
  appBasePath?: string;
  /** The steps this role can act on, resolved by the dashboard (#2259). */
  steps: ResolvedOnboardingStep[];
};

export function OnboardingBanner({ appBasePath, steps }: OnboardingBannerProps) {
  const t = useTranslations("onboarding");
  const router = useRouter();
  const [dismissed, setDismissed] = React.useState(false);

  useBrowserLayoutEffect(() => {
    try {
      if (localStorage.getItem(STORAGE_KEY) === "1") setDismissed(true);
    } catch {
      setDismissed(false);
    }
  }, []);

  const handleDismiss = React.useCallback(() => {
    try {
      localStorage.setItem(STORAGE_KEY, "1");
    } catch {
      // localStorage may be unavailable
    }
    setDismissed(true);
  }, []);

  const handleStepClick = React.useCallback(
    (step: OnboardingStep) => {
      if (step.href) {
        const resolvedHref = appBasePath
          ? `${appBasePath}${step.href}`
          : step.href;
        router.push(resolvedHref);
      }
    },
    [appBasePath, router]
  );

  if (dismissed || steps.length === 0) return null;

  const checklistSteps: OnboardingStep[] = steps.map((step) => ({
    id: step.id,
    title: t(`steps.${step.id}.title`),
    description: t(`steps.${step.id}.description`),
    completed: step.completed,
    href: step.href,
    actionLabel: step.href ? t(`steps.${step.id}.action`) : undefined,
  }));

  return (
    <OnboardingChecklist
      steps={checklistSteps}
      onStepClick={handleStepClick}
      onDismiss={handleDismiss}
    />
  );
}
