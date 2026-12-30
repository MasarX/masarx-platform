// Single source of truth for the UI-14 cross-surface WCAG 2.2 AA and RTL E2E regression suite (#3006).
// Pure evaluators live here with zero browser dependencies so unit tests exercise every rule in memory.

export type TextDirection = "ltr" | "rtl";

export const WCAG22_AA_TAGS = [
  "wcag2a",
  "wcag2aa",
  "wcag21a",
  "wcag21aa",
  "wcag22aa",
] as const;

/** WCAG 2.2 AA 2.5.8 minimum target size (24x24 CSS px). */
export const MIN_WCAG_TARGET_PX = 24;

/** Mobile touch target minimum (WCAG 2.5.5 / FieldOps baseline: 44x44 CSS px). */
export const MIN_TOUCH_TARGET_PX = 44;

const RTL_LANGUAGE_PREFIXES = new Set(["ar", "fa", "he", "ur"]);

export const CROSS_SURFACE_A11Y_SPECS = Object.freeze([
  {
    surface: "console-v2",
    specPath: "apps/console-v2/tests/a11y/cross-surface-rtl.a11y.spec.ts",
  },
  {
    surface: "console-and-portal",
    specPath: "tests/e2e/a11y-cross-surface-rtl.spec.ts",
  },
  {
    surface: "landing-and-tracking",
    specPath: "tests/landing-e2e/landing-cross-surface-rtl-a11y.spec.ts",
  },
  {
    surface: "fieldops-mobile",
    specPath: "tests/e2e/fieldops-mobile/fieldops-rtl-a11y.spec.ts",
  },
] as const);

export interface AxeViolationLike {
  readonly id: string;
  readonly impact?: string | null;
  readonly nodes: ReadonlyArray<{ readonly target: ReadonlyArray<unknown> }>;
}

export interface BlockingAxeSummary {
  readonly id: string;
  readonly impact: string;
  readonly targets: readonly string[];
}

export interface OverflowMetrics {
  readonly scrollWidth: number;
  readonly innerWidth: number;
}

export interface TargetBox {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

export interface TargetSizeFailure {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly minPx: number;
}

export interface RtlMirrorMetrics {
  readonly expectedDir: TextDirection;
  readonly expectedLocale: string;
  readonly htmlDir: string | null;
  readonly htmlLang: string | null;
  readonly computedDirection: string | null;
  readonly startBox: { readonly left: number; readonly right: number } | null;
  readonly endBox: { readonly left: number; readonly right: number } | null;
}

export interface FocusStopSample {
  readonly descriptor: string;
  readonly tabIndex: number;
  readonly hasVisibleIndicator: boolean;
  readonly obscured: boolean;
}

/** Resolve canonical text direction from a BCP-47 locale tag (e.g. "ar", "ar-SA", "en", "en-SA"). */
export function expectedDirectionForLocale(locale: string): TextDirection {
  const base = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return RTL_LANGUAGE_PREFIXES.has(base) ? "rtl" : "ltr";
}

/** Check whether an HTML lang attribute matches the expected locale or its base language subtag. */
export function matchesDocumentLang(
  actualLang: string | null | undefined,
  expectedLocale: string,
): boolean {
  if (!actualLang) return false;
  const normalizedActual = actualLang.trim().toLowerCase();
  const normalizedExpected = expectedLocale.trim().toLowerCase();
  if (!normalizedActual || !normalizedExpected) return false;
  if (normalizedActual === normalizedExpected) return true;
  const actualBase = normalizedActual.split(/[-_]/)[0];
  const expectedBase = normalizedExpected.split(/[-_]/)[0];
  return normalizedExpected.includes("-")
    ? normalizedActual === normalizedExpected
    : actualBase === expectedBase;
}

/** Extract blocking axe violations (serious/critical by default, or all impacts when strict). */
export function summarizeBlockingAxeViolations(
  violations: ReadonlyArray<AxeViolationLike>,
  options: { readonly includeAllImpacts?: boolean } = {},
): BlockingAxeSummary[] {
  const includeAll = options.includeAllImpacts === true;
  return violations
    .filter((violation) =>
      includeAll
        ? true
        : violation.impact === "critical" || violation.impact === "serious",
    )
    .map((violation) => ({
      id: violation.id,
      impact: violation.impact ?? "unknown",
      targets: violation.nodes
        .slice(0, 3)
        .map((node) => node.target.map(String).join(" ")),
    }));
}

/** Return an actionable overflow description when page scrollWidth exceeds viewport width. */
export function findHorizontalOverflow(
  metrics: OverflowMetrics,
  tolerancePx = 1,
): string | null {
  if (metrics.scrollWidth <= metrics.innerWidth + tolerancePx) return null;
  const excess = Math.round((metrics.scrollWidth - metrics.innerWidth) * 10) / 10;
  return `horizontal overflow: scrollWidth ${Math.round(metrics.scrollWidth)}px > innerWidth ${Math.round(metrics.innerWidth)}px (+${excess}px)`;
}

/** Identify visible interactive boxes smaller than minPx (allowing subpixel rounding tolerance). */
export function findSmallTargets(
  boxes: ReadonlyArray<TargetBox>,
  minPx: number,
  tolerancePx = 0.5,
): TargetSizeFailure[] {
  const threshold = minPx - tolerancePx;
  const failures: TargetSizeFailure[] = [];
  for (const box of boxes) {
    if (box.width <= 0 && box.height <= 0) continue;
    if (box.width < threshold || box.height < threshold) {
      failures.push({
        label: box.label,
        width: Math.round(box.width * 10) / 10,
        height: Math.round(box.height * 10) / 10,
        minPx,
      });
    }
  }
  return failures;
}

/** Verify document direction/language attributes and horizontal LTR/RTL mirroring of inline-start vs inline-end elements. */
export function evaluateRtlMirroring(metrics: RtlMirrorMetrics): string[] {
  const problems: string[] = [];
  if (metrics.htmlDir !== metrics.expectedDir) {
    problems.push(`html[dir] expected "${metrics.expectedDir}", got "${metrics.htmlDir ?? ""}"`);
  }
  if (!matchesDocumentLang(metrics.htmlLang, metrics.expectedLocale)) {
    problems.push(`html[lang] expected "${metrics.expectedLocale}", got "${metrics.htmlLang ?? ""}"`);
  }
  if (metrics.computedDirection !== metrics.expectedDir) {
    problems.push(
      `computed direction expected "${metrics.expectedDir}", got "${metrics.computedDirection ?? ""}"`,
    );
  }
  if (!metrics.startBox || !metrics.endBox) {
    problems.push("missing inline-start or inline-end landmark bounding box");
    return problems;
  }
  if (metrics.expectedDir === "ltr") {
    if (!(metrics.startBox.left < metrics.endBox.left)) {
      problems.push(
        `LTR inline-start (${Math.round(metrics.startBox.left)}px) must sit left of inline-end (${Math.round(metrics.endBox.left)}px)`,
      );
    }
  } else if (!(metrics.startBox.right > metrics.endBox.right)) {
    problems.push(
      `RTL inline-start (${Math.round(metrics.startBox.right)}px) must sit right of inline-end (${Math.round(metrics.endBox.right)}px)`,
    );
  }
  return problems;
}

/** Validate keyboard focus stops for WCAG 2.4.7 (visible focus), 2.4.11 (not obscured), and no positive tabindex. */
export function findFocusVisibilityProblems(
  stops: ReadonlyArray<FocusStopSample>,
  minStops = 1,
): string[] {
  const problems: string[] = [];
  if (stops.length < minStops) {
    problems.push(`expected at least ${minStops} keyboard focus stop(s), observed ${stops.length}`);
    return problems;
  }
  for (const stop of stops) {
    if (stop.tabIndex > 0) {
      problems.push(`positive tabindex (${stop.tabIndex}) on ${stop.descriptor}`);
    }
    if (!stop.hasVisibleIndicator) {
      problems.push(`no visible focus indicator on ${stop.descriptor}`);
    }
    if (stop.obscured) {
      problems.push(`focused element is completely obscured: ${stop.descriptor}`);
    }
  }
  return problems;
}
