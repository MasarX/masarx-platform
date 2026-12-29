import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// WCAG 2.2 AA axe pass over landing and public tracking (#301), in both themes,
// both languages and at desktop and phone width. Each run writes its axe JSON as evidence.
const PAGES = [
  { id: "landing-en", path: "/", lang: "en" },
  { id: "landing-ar", path: "/ar/", lang: "ar" },
  { id: "track-en", path: "/track/", lang: "en" },
  { id: "track-ar", path: "/ar/track/", lang: "ar" },
];
const VARIANTS = [
  { id: "light-1440", theme: "light", width: 1440, height: 900 },
  { id: "dark-1440", theme: "dark", width: 1440, height: 900 },
  { id: "light-390", theme: "light", width: 390, height: 844 },
  { id: "dark-390", theme: "dark", width: 390, height: 844 },
];
const WCAG22_AA_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const EVIDENCE_DIR = process.env.A11Y_EVIDENCE_DIR || join("test-results", "a11y-evidence");

async function assertDevFormNoticeContrast(page: import("@playwright/test").Page) {
  // Hosted Landing builds omit DEV-only notices. The assertion is active whenever
  // the DEV markup exists, which keeps this matrix reusable against both builds.
  if (!(await page.locator(".dev-form-notice").count())) return [];
  return page.locator(".dev-form-notice").evaluateAll((elements) => {
    const parseColor = (value: string) => {
      const match = value.match(/^rgba?\(([^)]+)\)$/);
      if (!match) return null;
      const channels = match[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      return [channels[0], channels[1], channels[2], channels[3] ?? 1] as const;
    };
    const composite = (foreground: readonly number[], background: readonly number[]) => {
      const alpha = foreground[3] ?? 1;
      return [0, 1, 2].map((index) => foreground[index] * alpha + background[index] * (1 - alpha));
    };
    const luminance = (rgb: readonly number[]) => {
      const linear = rgb.map((channel) => {
        const normalized = channel / 255;
        return normalized <= 0.04045
          ? normalized / 12.92
          : ((normalized + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const ratio = (foreground: readonly number[], background: readonly number[]) => {
      const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
      return (values[0] + 0.05) / (values[1] + 0.05);
    };

    return elements.map((element) => {
      const style = getComputedStyle(element);
      const foreground = parseColor(style.color);
      if (!foreground) throw new Error(`Unable to parse notice text color: ${style.color}`);
      const backgrounds: number[][] = [];
      let current: Element | null = element;
      while (current) {
        const background = parseColor(getComputedStyle(current).backgroundColor);
        if (background && background[3] > 0) backgrounds.push(background);
        current = current.parentElement;
      }
      let surface = [255, 255, 255];
      for (let index = backgrounds.length - 1; index >= 0; index -= 1) {
        surface = composite(backgrounds[index], surface);
      }
      return { id: element.id, ratio: ratio(foreground, surface) };
    });
  }).then((notices) => {
    for (const notice of notices) {
      if (notice.ratio < 4.5) {
        throw new Error(`${notice.id || ".dev-form-notice"} on ${page.url()} has ${notice.ratio.toFixed(2)}:1 contrast`);
      }
    }
    return notices;
  });
}

for (const variant of VARIANTS) {
  for (const target of PAGES) {
    test(`a11y wcag22 ${variant.id}: ${target.id}`, async ({ page }) => {
      await page.setViewportSize({ width: variant.width, height: variant.height });
      await page.goto(`${target.path}?motion=off&theme=${variant.theme}`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", variant.theme);
      await expect(page.locator("html")).toHaveAttribute("lang", target.lang);

      const results = await new AxeBuilder({ page }).withTags(WCAG22_AA_TAGS).analyze();

      await assertDevFormNoticeContrast(page);
      const noticeContrastViolations = results.violations.filter(
        (violation) => violation.id === "color-contrast"
          && violation.nodes.some((node) => node.target.some((targetSelector) => targetSelector.includes("dev-form-notice"))),
      );
      expect(noticeContrastViolations, `dev form notice contrast violations on ${target.id} (${variant.id})`).toEqual([]);

      mkdirSync(EVIDENCE_DIR, { recursive: true });
      writeFileSync(
        join(EVIDENCE_DIR, `landing--${variant.id}--${target.id}.json`),
        JSON.stringify(
          {
            screen: target.id,
            route: target.path,
            variant,
            tags: WCAG22_AA_TAGS,
            axeVersion: results.testEngine.version,
            timestamp: results.timestamp,
            violations: results.violations,
            incomplete: results.incomplete.map(({ id, impact, nodes }) => ({ id, impact, nodes: nodes.length })),
            passes: results.passes.map(({ id }) => id),
          },
          null,
          2
        )
      );

      const serious = results.violations
        .filter((v) => v.impact === "critical" || v.impact === "serious")
        .map((v) => ({ id: v.id, impact: v.impact, targets: v.nodes.slice(0, 3).map((n) => n.target.join(" ")) }));
      expect(serious, `serious/critical WCAG 2.2 AA violations on ${target.id} (${variant.id})`).toEqual([]);
    });
  }
}
