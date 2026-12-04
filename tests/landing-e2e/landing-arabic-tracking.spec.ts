import { expect, test, type Page } from "@playwright/test";

// Never track Arabic text (#1619, DESIGN.md section 9): Arabic letters join, and letter spacing pulls them apart.
// English keeps its tracking: each selector's letter-spacing stays its em factor times the font size.
const PAGES = [
  {
    path: "/",
    arPath: "/ar/",
    tracked: {
      ".eyebrow": 0.18,
      ".hero h1": -0.05,
      ".section h2": -0.03,
      ".card-title": -0.02,
      ".compare-old h3": -0.02,
      ".compare-new h3": -0.02,
      ".footer-col strong": 0.08,
    },
  },
  {
    path: "/track/",
    arPath: "/ar/track/",
    tracked: {
      ".eyebrow": 0.18,
      ".track-copy h1": -0.05,
      ".section h2": -0.03,
      ".track-step-index": 0.08,
      ".track-overview-pill": 0.08,
      ".track-lock": 0.08,
      ".track-request-banner-badge": 0.04,
      ".track-definition dt": 0.08,
      ".footer-col strong": 0.08,
    },
  },
] as const;

function spacing(page: Page, selector: string) {
  return page.evaluate(
    (sel) =>
      [...document.querySelectorAll(sel)].map((el) => {
        const style = getComputedStyle(el);
        return { letterSpacing: style.letterSpacing, fontSize: parseFloat(style.fontSize) };
      }),
    selector,
  );
}

async function open(page: Page, path: string, lang: "en" | "ar") {
  await page.goto(`${path}?motion=off`);
  await expect(page.locator("html")).toHaveAttribute("lang", lang);
}

for (const target of PAGES) {
  test.describe(`letter spacing on ${target.path}`, () => {
    test("Arabic eyebrows and headings are not tracked", async ({ page }) => {
      await open(page, target.arPath, "ar");
      for (const selector of Object.keys(target.tracked)) {
        const values = await spacing(page, selector);
        expect(values.length, selector).toBeGreaterThan(0);
        expect(
          values.map((v) => v.letterSpacing).filter((v) => v !== "normal" && v !== "0px"),
          selector,
        ).toEqual([]);
      }
    });

    test("no Arabic element on the page is tracked", async ({ page }) => {
      await open(page, target.arPath, "ar");
      const tracked = await page.evaluate(() =>
        [...document.querySelectorAll("*")]
          .filter((el) => (el.closest("[lang]")?.getAttribute("lang") ?? "").startsWith("ar"))
          .map((el) => ({ el: `${el.tagName.toLowerCase()}.${[...el.classList].join(".")}`, ls: getComputedStyle(el).letterSpacing }))
          .filter(({ ls }) => ls !== "normal" && ls !== "0px"),
      );
      expect(tracked).toEqual([]);
    });

    test("English keeps its Latin tracking", async ({ page }) => {
      await open(page, target.path, "en");
      for (const [selector, em] of Object.entries(target.tracked)) {
        const values = await spacing(page, selector);
        expect(values.length, selector).toBeGreaterThan(0);
        for (const v of values) {
          expect(parseFloat(v.letterSpacing), selector).toBeCloseTo(em * v.fontSize, 1);
        }
      }
    });
  });
}
