import { expect, test, type Locator, type Page } from "@playwright/test";

// Keyboard focus inside any .reveal section reveals the section and its staggered cards
// immediately with zero opacity fade, and keeps them visible after focus leaves
// (#1888, WCAG 2.2 2.4.7 Focus Visible, 2.4.11 Focus Not Obscured).

const ROUTES = ["/", "/ar/"] as const;
const VIEWPORTS = [
  { id: "desktop", width: 1440, height: 900 },
  { id: "phone", width: 390, height: 844 },
] as const;

function revealState(locator: Locator) {
  return locator.evaluate((el) => {
    const section = el.closest(".reveal, [data-reveal]") as HTMLElement | null;
    const card = el.closest(".cap-card, .compare-card, .step-card, .grid-2 .card") as HTMLElement | null;
    const sectionStyle = section ? getComputedStyle(section) : null;
    const cardStyle = card ? getComputedStyle(card) : null;
    return {
      sectionOpacity: sectionStyle?.opacity ?? null,
      sectionTransform: sectionStyle?.transform ?? null,
      sectionTransitionDuration: sectionStyle?.transitionDuration ?? null,
      sectionInView: section?.classList.contains("is-inview") ?? false,
      sectionFocusRevealed: section?.classList.contains("is-focus-revealed") ?? false,
      cardOpacity: cardStyle?.opacity ?? null,
      cardTransform: cardStyle?.transform ?? null,
      cardTransitionDuration: cardStyle?.transitionDuration ?? null,
      cardAnimationName: cardStyle?.animationName ?? null,
      cardVisible: card
        ? card.classList.contains("is-card-visible") || card.classList.contains("is-step-visible")
        : null,
      cardFocusRevealed: card ? card.classList.contains("is-focus-revealed") : null,
    };
  });
}

function isFocusedControlVisibleAndUnobscured(locator: Locator) {
  return locator.evaluate((el) => {
    const header = document.querySelector(".header");
    const headerBottom = header ? header.getBoundingClientRect().bottom : 0;
    const r = el.getBoundingClientRect();
    const left = Math.max(r.left, 0);
    const top = Math.max(r.top, headerBottom);
    const width = Math.min(r.right, window.innerWidth) - left;
    const height = Math.min(r.bottom, window.innerHeight) - top;
    if (width <= 0 || height <= 0) return false;
    return [[0.5, 0.5], [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]]
      .map(([fx, fy]) => [left + width * fx, top + height * fy])
      .some(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el)));
      });
  });
}

async function openWithMotion(page: Page, path: string, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(path);
  await expect(page.locator("html")).toHaveAttribute("data-motion", "on");
}

for (const path of ROUTES) {
  for (const viewport of VIEWPORTS) {
    test(`focus reveals .reveal sections immediately without fade on ${path} (${viewport.id})`, async ({ page }) => {
      await openWithMotion(page, path, viewport);

      // Reproduce #1888: Skip to content, then Tab past the two hero links onto the first disclosure.
      await page.keyboard.press("Tab");
      await expect(page.locator(".skip-link")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator("main#main")).toBeFocused();

      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");

      const firstDisclosure = page.locator("#capabilities .cap-card summary").first();
      await expect(firstDisclosure).toBeFocused();

      expect(
        await revealState(firstDisclosure),
        "first disclosure section and card must be immediately visible with zero fade on focus",
      ).toEqual({
        sectionOpacity: "1",
        sectionTransform: "none",
        sectionTransitionDuration: "0s",
        sectionInView: true,
        sectionFocusRevealed: true,
        cardOpacity: "1",
        cardTransform: "none",
        cardTransitionDuration: "0s",
        cardAnimationName: "none",
        cardVisible: true,
        cardFocusRevealed: true,
      });

      await expect.poll(
        () => isFocusedControlVisibleAndUnobscured(firstDisclosure),
        { message: "focused disclosure scrolls clear of the sticky header" },
      ).toBe(true);

      // Moving focus to a later unrevealed .reveal section reveals it immediately and keeps #capabilities visible.
      const firstFaq = page.locator("#faq details summary").first();
      await firstFaq.focus();
      await expect(firstFaq).toBeFocused();

      expect(
        await revealState(firstFaq),
        "FAQ reveal section must be immediately visible with zero fade on focus",
      ).toEqual({
        sectionOpacity: "1",
        sectionTransform: "none",
        sectionTransitionDuration: "0s",
        sectionInView: true,
        sectionFocusRevealed: true,
        cardOpacity: null,
        cardTransform: null,
        cardTransitionDuration: null,
        cardAnimationName: null,
        cardVisible: null,
        cardFocusRevealed: null,
      });

      expect(
        await revealState(firstDisclosure),
        "previously focus-revealed section stays visible after focus leaves",
      ).toEqual({
        sectionOpacity: "1",
        sectionTransform: "none",
        sectionTransitionDuration: "0s",
        sectionInView: true,
        sectionFocusRevealed: true,
        cardOpacity: "1",
        cardTransform: "none",
        cardTransitionDuration: "0s",
        cardAnimationName: "none",
        cardVisible: true,
        cardFocusRevealed: true,
      });

      // Blurring the FAQ keeps it visible as well.
      await firstFaq.evaluate((el) => (el as HTMLElement).blur());
      expect(
        await revealState(firstFaq),
        "FAQ reveal section stays visible after blur",
      ).toEqual({
        sectionOpacity: "1",
        sectionTransform: "none",
        sectionTransitionDuration: "0s",
        sectionInView: true,
        sectionFocusRevealed: true,
        cardOpacity: null,
        cardTransform: null,
        cardTransitionDuration: null,
        cardAnimationName: null,
        cardVisible: null,
        cardFocusRevealed: null,
      });
    });
  }
}
