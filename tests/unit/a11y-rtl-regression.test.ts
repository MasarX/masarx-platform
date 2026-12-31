import * as fs from "node:fs";
import * as path from "node:path";
import {
  CROSS_SURFACE_A11Y_SPECS,
  MIN_TOUCH_TARGET_PX,
  MIN_WCAG_TARGET_PX,
  WCAG22_AA_TAGS,
  evaluateRtlMirroring,
  expectedDirectionForLocale,
  findFocusVisibilityProblems,
  findHorizontalOverflow,
  findSmallTargets,
  matchesDocumentLang,
  summarizeBlockingAxeViolations,
} from "../shared/a11y-rtl-contract";

const REPO_ROOT = path.resolve(__dirname, "../..");

describe("UI-14 cross-surface WCAG 2.2 AA and RTL regression contract (#3006)", () => {
  it("resolves canonical text direction and HTML lang subtags for EN, AR, and UR locales", () => {
    expect(expectedDirectionForLocale("en")).toBe("ltr");
    expect(expectedDirectionForLocale("en-SA")).toBe("ltr");
    expect(expectedDirectionForLocale("ar")).toBe("rtl");
    expect(expectedDirectionForLocale("ar-SA")).toBe("rtl");
    expect(expectedDirectionForLocale("ur-PK")).toBe("rtl");

    expect(matchesDocumentLang("ar", "ar")).toBe(true);
    expect(matchesDocumentLang("ar-SA", "ar")).toBe(true);
    expect(matchesDocumentLang("ar-SA", "ar-SA")).toBe(true);
    expect(matchesDocumentLang("en-US", "ar")).toBe(false);
    expect(matchesDocumentLang("ar", "ar-SA")).toBe(false);
    expect(matchesDocumentLang(null, "en")).toBe(false);
  });

  it("keeps WCAG 2.2 AA tags complete and filters blocking axe violations accurately", () => {
    expect(WCAG22_AA_TAGS).toEqual(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]);

    const sampleViolations = [
      { id: "color-contrast", impact: "serious", nodes: [{ target: [".btn-muted"] }] },
      { id: "landmark-one-main", impact: "moderate", nodes: [{ target: ["body"] }] },
      { id: "button-name", impact: "critical", nodes: [{ target: ["button.icon-only"] }] },
    ];

    expect(summarizeBlockingAxeViolations(sampleViolations)).toEqual([
      { id: "color-contrast", impact: "serious", targets: [".btn-muted"] },
      { id: "button-name", impact: "critical", targets: ["button.icon-only"] },
    ]);
    expect(
      summarizeBlockingAxeViolations(sampleViolations, { includeAllImpacts: true }),
    ).toHaveLength(3);
  });

  it("detects horizontal overflow beyond the 1px subpixel tolerance", () => {
    expect(findHorizontalOverflow({ scrollWidth: 390, innerWidth: 390 })).toBeNull();
    expect(findHorizontalOverflow({ scrollWidth: 391, innerWidth: 390 })).toBeNull();
    expect(findHorizontalOverflow({ scrollWidth: 394, innerWidth: 390 })).toContain(
      "scrollWidth 394px > innerWidth 390px (+4px)",
    );
  });

  it("enforces 24x24 WCAG 2.5.8 and 44x44 mobile touch target minimums", () => {
    expect(MIN_WCAG_TARGET_PX).toBe(24);
    expect(MIN_TOUCH_TARGET_PX).toBe(44);

    const boxes = [
      { label: "button.ok", width: 24, height: 24 },
      { label: "button.subpixel-ok", width: 23.6, height: 24 },
      { label: "button.too-small", width: 18, height: 24 },
      { label: "button.hidden", width: 0, height: 0 },
    ];
    expect(findSmallTargets(boxes, MIN_WCAG_TARGET_PX)).toEqual([
      { label: "button.too-small", width: 18, height: 24, minPx: 24 },
    ]);

    const touchBoxes = [
      { label: "tab.tasks", width: 72, height: 48 },
      { label: "button.compact", width: 40, height: 44 },
    ];
    expect(findSmallTargets(touchBoxes, MIN_TOUCH_TARGET_PX)).toEqual([
      { label: "button.compact", width: 40, height: 44, minPx: 44 },
    ]);
  });

  it("verifies LTR and RTL horizontal landmark mirroring and catches unmirrored layouts", () => {
    expect(
      evaluateRtlMirroring({
        expectedDir: "ltr",
        expectedLocale: "en",
        htmlDir: "ltr",
        htmlLang: "en",
        computedDirection: "ltr",
        startBox: { left: 0, right: 240 },
        endBox: { left: 240, right: 1440 },
      }),
    ).toEqual([]);

    expect(
      evaluateRtlMirroring({
        expectedDir: "rtl",
        expectedLocale: "ar",
        htmlDir: "rtl",
        htmlLang: "ar",
        computedDirection: "rtl",
        startBox: { left: 1200, right: 1440 },
        endBox: { left: 0, right: 1200 },
      }),
    ).toEqual([]);

    const unmirrored = evaluateRtlMirroring({
      expectedDir: "rtl",
      expectedLocale: "ar",
      htmlDir: "ltr",
      htmlLang: "en",
      computedDirection: "ltr",
      startBox: { left: 0, right: 240 },
      endBox: { left: 240, right: 1440 },
    });
    expect(unmirrored).toEqual([
      'html[dir] expected "rtl", got "ltr"',
      'html[lang] expected "ar", got "en"',
      'computed direction expected "rtl", got "ltr"',
      "RTL inline-start (240px) must sit right of inline-end (1440px)",
    ]);
  });

  it("flags invisible focus indicators, obscured stops, and positive tabindex values", () => {
    expect(
      findFocusVisibilityProblems([
        { descriptor: "a.skip-link", tabIndex: 0, hasVisibleIndicator: true, obscured: false },
        { descriptor: "button.primary", tabIndex: 0, hasVisibleIndicator: true, obscured: false },
      ]),
    ).toEqual([]);

    expect(
      findFocusVisibilityProblems([
        { descriptor: "button.bad-order", tabIndex: 3, hasVisibleIndicator: false, obscured: true },
      ]),
    ).toEqual([
      "positive tabindex (3) on button.bad-order",
      "no visible focus indicator on button.bad-order",
      "focused element is completely obscured: button.bad-order",
    ]);

    expect(findFocusVisibilityProblems([], 2)).toEqual([
      "expected at least 2 keyboard focus stop(s), observed 0",
    ]);
  });

  it("registers all cross-surface E2E specs on disk and wires them to the shared contract", () => {
    expect(CROSS_SURFACE_A11Y_SPECS.map((entry) => entry.surface)).toEqual([
      "console-v2",
      "console-and-portal",
      "landing-and-tracking",
      "fieldops-mobile",
    ]);

    for (const entry of CROSS_SURFACE_A11Y_SPECS) {
      const absolutePath = path.join(REPO_ROOT, entry.specPath);
      expect(fs.existsSync(absolutePath)).toBe(true);
      const source = fs.readFileSync(absolutePath, "utf8");
      expect(source).toContain("a11y-rtl-playwright");
    }
  });
});
