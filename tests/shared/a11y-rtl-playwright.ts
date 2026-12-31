// Live Playwright helpers built on tests/shared/a11y-rtl-contract.ts for UI-14 (#3006).

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import {
  WCAG22_AA_TAGS,
  evaluateRtlMirroring,
  expectedDirectionForLocale,
  findFocusVisibilityProblems,
  findHorizontalOverflow,
  findSmallTargets,
  matchesDocumentLang,
  summarizeBlockingAxeViolations,
  type FocusStopSample,
  type TargetBox,
  type TextDirection,
} from "./a11y-rtl-contract";

export interface WcagScanOptions {
  readonly disableRules?: readonly string[];
  readonly includeSelector?: string;
  readonly includeAllImpacts?: boolean;
}

export async function expectDocumentLocaleAndDirection(
  page: Page,
  expected: { readonly locale: string; readonly dir?: TextDirection },
  context: string,
): Promise<void> {
  const dir = expected.dir ?? expectedDirectionForLocale(expected.locale);
  await expect(page.locator("html"), `${context}: html[dir]`).toHaveAttribute("dir", dir);
  const actual = await page.evaluate(() => ({
    lang: document.documentElement.getAttribute("lang"),
    dir: document.documentElement.getAttribute("dir"),
    computedDirection: getComputedStyle(document.documentElement).direction,
  }));
  expect(
    matchesDocumentLang(actual.lang, expected.locale),
    `${context}: html[lang] "${actual.lang ?? ""}" should match "${expected.locale}"`,
  ).toBe(true);
  expect(actual.computedDirection, `${context}: computed root direction`).toBe(dir);
}

export async function expectNoHorizontalOverflow(
  page: Page,
  context: string,
  tolerancePx = 1,
): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  const overflow = findHorizontalOverflow(metrics, tolerancePx);
  expect(overflow, `${context}: ${overflow ?? "ok"}`).toBeNull();
}

export async function expectWcag22AA(
  page: Page,
  context: string,
  options: WcagScanOptions = {},
): Promise<void> {
  let builder = new AxeBuilder({ page }).withTags([...WCAG22_AA_TAGS]);
  if (options.includeSelector) {
    builder = builder.include(options.includeSelector);
  }
  if (options.disableRules && options.disableRules.length > 0) {
    builder = builder.disableRules([...options.disableRules]);
  }
  const results = await test.step(`WCAG 2.2 AA scan (${context})`, () => builder.analyze());
  const blocking = summarizeBlockingAxeViolations(results.violations, {
    includeAllImpacts: options.includeAllImpacts,
  });
  await test.info().attach(`wcag22-${context.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`, {
    body: JSON.stringify({
      context,
      tags: WCAG22_AA_TAGS,
      blockingCount: blocking.length,
      blocking,
      totalViolations: results.violations.length,
    }),
    contentType: "application/json",
  });
  expect(
    blocking,
    `${context}: WCAG 2.2 AA blocking violations (${blocking.map((item) => `${item.impact}:${item.id}`).join(", ")})`,
  ).toEqual([]);
}

export async function expectMinInteractiveTargets(
  page: Page,
  selector: string,
  minPx: number,
  context: string,
  tolerancePx = 0.5,
): Promise<void> {
  const boxes: TargetBox[] = await page.evaluate((query) => {
    const found: TargetBox[] = [];
    for (const node of document.querySelectorAll<HTMLElement>(query)) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        continue;
      }
      if ((node as HTMLButtonElement).disabled || node.closest("[inert], [aria-hidden='true']")) {
        continue;
      }
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      // Ignore visually hidden skip links or off-screen sr-only controls (including Tailwind 1x1px clip).
      if (
        style.clip === "rect(0px, 0px, 0px, 0px)" ||
        style.clipPath === "inset(50%)" ||
        (rect.width <= 1 && rect.height <= 1 && style.overflow === "hidden")
      ) {
        continue;
      }
      if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= window.innerWidth) continue;
      const aria = node.getAttribute("aria-label")?.trim();
      const text = node.textContent?.trim().slice(0, 32);
      const cls = node.className && typeof node.className === "string" ? `.${node.className.trim().split(/\s+/)[0]}` : "";
      found.push({
        label: `${node.tagName.toLowerCase()}${cls}${aria ? `[${aria}]` : text ? `[${text}]` : ""}`,
        width: rect.width,
        height: rect.height,
      });
    }
    return found;
  }, selector);

  expect(boxes.length, `${context}: expected at least one visible target for "${selector}"`).toBeGreaterThan(0);
  const failures = findSmallTargets(boxes, minPx, tolerancePx);
  expect(failures, `${context}: interactive targets must meet ${minPx}x${minPx}px`).toEqual([]);
}

export async function expectRtlHorizontalMirror(
  page: Page,
  params: {
    readonly locale: string;
    readonly dir?: TextDirection;
    readonly startSelector: string;
    readonly endSelector: string;
    readonly context: string;
  },
): Promise<void> {
  const expectedDir = params.dir ?? expectedDirectionForLocale(params.locale);
  const metrics = await page.evaluate(
    ({ startSelector, endSelector }) => {
      const startEl = document.querySelector<HTMLElement>(startSelector);
      const endEl = document.querySelector<HTMLElement>(endSelector);
      const readBox = (el: HTMLElement | null) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 ? { left: rect.left, right: rect.right } : null;
      };
      return {
        htmlDir: document.documentElement.getAttribute("dir"),
        htmlLang: document.documentElement.getAttribute("lang"),
        computedDirection: getComputedStyle(document.documentElement).direction,
        startBox: readBox(startEl),
        endBox: readBox(endEl),
      };
    },
    { startSelector: params.startSelector, endSelector: params.endSelector },
  );

  const problems = evaluateRtlMirroring({
    expectedDir,
    expectedLocale: params.locale,
    ...metrics,
  });
  expect(problems, `${params.context}: RTL mirror geometry check`).toEqual([]);
}

export async function expectKeyboardFocusVisible(
  page: Page,
  context: string,
  options: { readonly maxStops?: number; readonly minStops?: number } = {},
): Promise<FocusStopSample[]> {
  const maxStops = options.maxStops ?? 8;
  const minStops = options.minStops ?? 2;

  await page.evaluate(() => {
    const keys = [
      "outlineStyle",
      "outlineWidth",
      "outlineColor",
      "boxShadow",
      "borderColor",
      "backgroundColor",
      "color",
      "textDecorationLine",
    ] as const;
    const snapshot = (el: Element) => {
      const style = getComputedStyle(el);
      return keys.map((key) => style[key]).join("|");
    };
    const baseline = new WeakMap<Element, string>();
    for (const el of document.querySelectorAll("*")) {
      baseline.set(el, snapshot(el));
    }
    (window as unknown as { __a11yRtlFocusProbe?: { baseline: WeakMap<Element, string>; snapshot: (el: Element) => string } })
      .__a11yRtlFocusProbe = { baseline, snapshot };

    window.scrollTo(0, 0);
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute("tabindex");
  });

  const stops: FocusStopSample[] = [];
  for (let index = 0; index < maxStops; index += 1) {
    await page.keyboard.press("Tab");
    const sample = await page.evaluate(async (): Promise<FocusStopSample | null> => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body || el === document.documentElement) return null;
      await Promise.all(
        document
          .getAnimations()
          .filter((animation) => animation instanceof CSSTransition)
          .map((animation) => animation.finished.catch(() => undefined)),
      );
      const probe = (
        window as unknown as {
          __a11yRtlFocusProbe?: { baseline: WeakMap<Element, string>; snapshot: (target: Element) => string };
        }
      ).__a11yRtlFocusProbe;
      const style = getComputedStyle(el);
      const hasVisibleIndicator =
        (style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0) ||
        style.boxShadow !== "none" ||
        (probe ? probe.baseline.get(el) !== probe.snapshot(el) : false);
      const rect = el.getBoundingClientRect();
      const label = (el as HTMLInputElement).labels?.[0] ?? el.closest("label");
      const left = Math.max(rect.left, 0);
      const top = Math.max(rect.top, 0);
      const width = Math.min(rect.right, window.innerWidth) - left;
      const height = Math.min(rect.bottom, window.innerHeight) - top;
      const visible =
        width > 0 &&
        height > 0 &&
        [
          [0.5, 0.5],
          [0.15, 0.15],
          [0.85, 0.15],
          [0.15, 0.85],
          [0.85, 0.85],
        ].some(([fx, fy]) => {
          const hit = document.elementFromPoint(left + width * fx, top + height * fy);
          return Boolean(
            hit &&
              (hit === el || el.contains(hit) || hit.contains(el) || (label && label.contains(hit))),
          );
        });
      const cls = el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/)[0]}` : "";
      const id = el.id ? `#${el.id}` : "";
      return {
        descriptor: `${el.tagName.toLowerCase()}${id}${cls}`,
        tabIndex: el.tabIndex,
        hasVisibleIndicator,
        obscured: !visible,
      };
    });
    if (!sample) break;
    stops.push(sample);
  }

  const problems = findFocusVisibilityProblems(stops, minStops);
  expect(problems, `${context}: keyboard focus visibility & order`).toEqual([]);
  return stops;
}
