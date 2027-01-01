"use client";

import { useEffect } from "react";
import type { Metric } from "web-vitals";
import { stripBasePath } from "../../packages/ui/src/navigation-paths";
import { reportUiEvent } from "@masarx/ui/client";
import { resolveRumRelease, sanitizeRumRoute } from "@masarx/ui/web-rum";

export function WebRumReporter({ surface, appBasePath }: { surface: string; appBasePath: string }) {
  useEffect(() => {
    let cancelled = false;
    const route = sanitizeRumRoute(
      stripBasePath(window.location.pathname, appBasePath),
      process.env.NEXT_PUBLIC_RUM_ROUTES ?? ""
    );
    void import("web-vitals").then(({ onCLS, onINP, onLCP }) => {
      if (cancelled) return;
      const handleMetric = (metric: Metric) => {
        if (cancelled) return;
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
  }, [surface, appBasePath]);

  return null;
}
