import { expect, test } from "@playwright/test";

const technicalTerms = /\b(?:MasarX|FieldOps|FastFleet|Webhooks?|SLA|SDK|JSON|XML|CSV|form-data|HTTP|3PL|ORD-4821|POST \/ingest — 2ms|EN)\b/g;

for (const [path, heading] of [
  ["/ar/", "اربط أنظمة التوصيل"],
  ["/ar/track/", "اعثر على شحنتك"],
] as const) {
  test(`${path} renders Arabic copy and controls in RTL`, async ({ page }) => {
    await page.goto(`${path}?motion=off`);
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(page.locator("h1")).toContainText(heading);
    await expect(page.locator("[data-lang-toggle]")).toHaveText("EN");

    const copy = await page.evaluate(() => {
      const values: string[] = [];
      // Include visible unmarked text and collapsed translated FAQs. Numeric counters are separate from their labels.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!parent || parent.hasAttribute("data-count-to")) continue;
        if (parent.hasAttribute("data-i18n") || parent.getClientRects().length) values.push(node.textContent ?? "");
      }
      for (const el of document.querySelectorAll("[aria-label], [placeholder]")) {
        values.push(el.getAttribute("aria-label") ?? "");
        const placeholder = el.getAttribute("placeholder") ?? "";
        // Only input examples can stay Latin. Instructions in those same fields must still be translated.
        if (!/^(?:\S+@\S+\.\S+|https:\/\/\S+|\+\d+X+|TRK-\d+-\d+|RAHA\d+)$/.test(placeholder)) values.push(placeholder);
      }
      return values;
    });
    expect(copy.filter((value) => value && /\p{Script=Latin}/u.test(value.replace(technicalTerms, "")))).toEqual([]);
  });
}
