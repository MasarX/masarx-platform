"use client";

import { useEffect } from "react";
import { reportUiEvent } from "@masarx/ui/client";
import { resolveRumRelease, sanitizeRumRoute } from "@masarx/ui/web-rum";

export function WebRumReporter({ surface }: { surface: string }) {
  useEffect(() => {
    let cancelled = false;
    void import("web-vitals").then(({ onCLS, onINP, onLCP }) => {
      if (cancelled) return;
      const handleMetric = (metric: { name: string; value: number; rating: string; delta: number; navigationType: string; id: string }) => {
        const route = sanitizeRumRoute(window.location.pathname);
        reportUiEvent({
          type: `web_vital.${metric.name.toLowerCase()}`,
          timestamp: new Date().toISOString(),
          context: route,
          name: metric.name.toLowerCase(),
          meta: {
            surface,
            route,
            release: resolveRumRelease(process.env.NEXT_PUBLIC_RELEASE ?? process.env.NEXT_PUBLIC_COMMIT_SHA),
            value: metric.value,
            rating: metric.rating,
            delta: metric.delta,
            navigationType: metric.navigationType,
            metricId: metric.id,
          },
        });
      };
      onCLS(handleMetric);
      onINP(handleMetric);
      onLCP(handleMetric);
    }).catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [surface]);

  return null;
}
