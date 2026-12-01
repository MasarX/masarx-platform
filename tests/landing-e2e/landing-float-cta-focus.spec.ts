import { expect, test, type Locator, type Page } from "@playwright/test";

// The floating "Contact sales" link is never hidden while it holds focus, and it hides once focus
// leaves (#1427, WCAG 2.2 2.4.11 Focus Not Obscured).

// Scroll a section into view and resolve after the page's own observers have seen it: observers are
// notified in creation order, so this later observer runs after the page's float observers.
async function scrollToSection(page: Page, id: string) {
  await page.evaluate((sectionId) => new Promise<void>((resolve) => {
    const section = document.getElementById(sectionId);
    if (!section) throw new Error(`Missing section #${sectionId}`);
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        resolve();
      }
    });
    observer.observe(section);
    section.scrollIntoView({ behavior: "instant", block: "start" });
  }), id);
}

function focusState(link: Locator) {
  return link.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      focused: document.activeElement === el,
      ariaHiddenAncestor: el.closest('[aria-hidden="true"]') !== null,
      hitTestFindsLink: !!hit && (hit === el || el.contains(hit)),
      opacity: getComputedStyle(el.closest("[data-float-cta]") as Element).opacity,
    };
  });
}

for (const path of ["/", "/ar/"]) {
  test(`floating CTA stays shown while focused and hides after blur on ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(path);
    await expect(page.locator("html")).toHaveAttribute("data-motion", "on");

    const float = page.locator("[data-float-cta]");
    const link = float.locator("a");

    // 1. Show the float (hero and contact both out of view) and focus its link during the fade-in.
    await scrollToSection(page, "capabilities");
    await expect(float).toHaveClass(/\bis-visible\b/);
    await link.focus();
    expect(await focusState(link), "focus shows the float at once, with no fade").toEqual({
      focused: true,
      ariaHiddenAncestor: false,
      hitTestFindsLink: true,
      opacity: "1",
    });

    // 2. Trigger the hide condition: the contact section comes into view.
    await scrollToSection(page, "contact");

    // 3. The focused link is still shown, exposed and hit-testable.
    expect(await focusState(link), "the float stays shown while it holds focus").toEqual({
      focused: true,
      ariaHiddenAncestor: false,
      hitTestFindsLink: true,
      opacity: "1",
    });
    await expect(link).toHaveAttribute("tabindex", "0");

    // 4. Once focus leaves, the float re-evaluates and hides.
    await link.evaluate((el) => (el as HTMLElement).blur());
    await expect(float).not.toHaveClass(/\bis-visible\b/);
    await expect(float).toHaveAttribute("aria-hidden", "true");
    await expect(link).toHaveAttribute("tabindex", "-1");
  });
}
