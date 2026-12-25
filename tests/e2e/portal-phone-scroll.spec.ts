import { expect, test, type Page } from "@playwright/test";
import { getPortalBasePath } from "./utils/base-paths";
import { loadDemoContext } from "./utils/demo-accounts";
import { ensureSignedIn } from "./utils/session";

// #433: below the lg breakpoint the document scrolls, the nested panel padding collapses so
// forms get the width, and the empty toolbar is hidden. The checks walk up from the page
// content, so they hold for the signed-out frame as well as the shared app shell.
// The locale is fixed per build, so each case also runs right-to-left by flipping <html dir>.
const PHONES = [360, 390] as const;
const SCHEMES = ["light", "dark"] as const;
const DIRS = ["ltr", "rtl"] as const;
const signInHost = '[data-testid="portal-auth-required-sign-in"]';
const shellContent = '[data-testid="portal-app-shell-content"]';
const demoContext = loadDemoContext();

async function setDir(page: Page, dir: string) {
  await page.evaluate((value) => {
    document.documentElement.dir = value;
    window.scrollTo({ top: 0, behavior: "instant" });
  }, dir);
}

// Appends a tall spacer beside `selector` and reports the scroll boxes between it and <body>.
async function scrollFacts(page: Page, selector: string) {
  return page.evaluate((query) => {
    const node = document.querySelector(query);
    const target = node?.parentElement;
    if (!target) throw new Error(`missing ${query}`);
    let spacer = target.querySelector<HTMLElement>(":scope > [data-scroll-spacer]");
    if (!spacer) {
      spacer = document.createElement("div");
      spacer.dataset.scrollSpacer = "";
      spacer.style.height = "3000px";
      target.appendChild(spacer);
    }
    const boxes: string[] = [];
    for (let el: Element | null = target; el && el !== document.body; el = el.parentElement) {
      const overflowY = getComputedStyle(el).overflowY;
      if (overflowY !== "visible" && overflowY !== "clip") boxes.push(`${el.tagName.toLowerCase()} ${overflowY}`);
    }
    window.scrollTo({ top: 400, behavior: "instant" });
    return { boxes, scrollY: window.scrollY };
  }, selector);
}

async function expectDocumentScrolls(page: Page, selector: string) {
  const facts = await scrollFacts(page, selector);
  expect(facts.boxes, "no inner scroll box around the page").toEqual([]);
  expect(facts.scrollY, "the window scrolls").toBe(400);
}

// One bar on a phone, with the menu button in it.
async function expectOneBar(page: Page) {
  await expect(page.getByRole("banner")).toHaveCount(1);
  const toolbar = page.getByTestId("portal-app-shell-toolbar");
  if (await toolbar.isVisible()) {
    await expect(toolbar.getByTestId("portal-app-shell-mobile-open")).toBeVisible();
  }
}

async function signInDemoUser(page: Page) {
  const user = demoContext.users.find((candidate) => ["client", "sender"].includes(candidate.scope_type ?? ""));
  test.skip(!user, "Requires a portal demo user.");
  await ensureSignedIn({
    page,
    basePath: getPortalBasePath(),
    authTestId: "portal-auth-required",
    email: user!.email,
    password: demoContext.password ?? "",
    scopeType: user!.scope_type ?? null,
  });
  await expect(page.locator(shellContent)).toBeVisible();
}

for (const width of PHONES) {
  for (const scheme of SCHEMES) {
    test(`portal phone ${width} ${scheme}: signed-out sign-in scrolls the page and gives the form room`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(getPortalBasePath() || "/");
      const signIn = page.locator(signInHost);
      await expect(signIn).toHaveAttribute("data-hydrated", "true");

      for (const dir of DIRS) {
        await setDir(page, dir);
        const fieldWidth = await signIn
          .locator('input[type="email"]')
          .evaluate((node) => node.getBoundingClientRect().width);
        // Nested panels left about 55% of the width on main; the fix leaves well over 65%.
        expect(fieldWidth, `email field width at ${width} px (${dir})`).toBeGreaterThanOrEqual(width * 0.65);
        await expectOneBar(page);
        await expectDocumentScrolls(page, signInHost);
      }
    });
  }

  test(`portal phone ${width}: signed-in pages scroll the page`, async ({ page }) => {
    test.skip(!demoContext.available, demoContext.reason ?? "Demo accounts missing.");
    await page.setViewportSize({ width, height: 844 });
    await signInDemoUser(page);
    await expect(page.getByTestId("portal-app-shell-toolbar")).toHaveCount(1);
    for (const dir of DIRS) {
      await setDir(page, dir);
      await expectOneBar(page);
      await expectDocumentScrolls(page, `${shellContent} > *`);
    }
  });
}

test("portal desktop keeps the shell frame: signed-in pages scroll inside the shell", async ({ page }) => {
  test.skip(!demoContext.available, demoContext.reason ?? "Demo accounts missing.");
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInDemoUser(page);
  const facts = await scrollFacts(page, `${shellContent} > *`);
  expect(facts.boxes[0]).toBe("div auto");
  expect(facts.scrollY).toBe(0);
});
