import { expect, test, type Page } from "@playwright/test";
import { MIN_WCAG_TARGET_PX, type TextDirection } from "../shared/a11y-rtl-contract";
import {
  expectDocumentLocaleAndDirection,
  expectKeyboardFocusVisible,
  expectMinInteractiveTargets,
  expectNoHorizontalOverflow,
  expectWcag22AA,
} from "../shared/a11y-rtl-playwright";
import { getConsoleBaseUrl, getPortalBaseUrl } from "./utils/base-urls";

// UI-14 (#3006): Cross-surface WCAG 2.2 AA and RTL E2E regression suite for
// Portal (server-rendered EN/AR via masarx-portal-locale cookie) and Legacy Console.

const consoleBaseUrl = getConsoleBaseUrl();
const portalBaseUrl = getPortalBaseUrl();
const PORTAL_LOCALE_COOKIE = "masarx-portal-locale";

const VIEWPORTS = [
  { id: "desktop-1440", width: 1440, height: 900 },
  { id: "phone-390", width: 390, height: 844 },
] as const;

const PORTAL_ROUTES = [
  {
    name: "home",
    path: "/",
    readySelector:
      '[data-testid="portal-dashboard-ready"], [data-testid="portal-dashboard-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]',
  },
  {
    name: "tracking",
    path: "/tracking",
    readySelector:
      '[data-testid="portal-tracking-form"], [data-testid="portal-tracking-error"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]',
  },
  {
    name: "help",
    path: "/help",
    readySelector:
      '[data-testid="portal-help-ready"], [data-testid="portal-auth-required"], [data-testid="portal-missing-env"]',
  },
] as const;

const LEGACY_CONSOLE_ROUTES = [
  {
    name: "home",
    path: "/",
    readySelector:
      '[data-testid="console-dashboard-ready"], [data-testid="console-dashboard-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]',
  },
  {
    name: "access-overview",
    path: "/access",
    readySelector:
      '[data-testid="console-access-ready"], [data-testid="console-access-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]',
  },
  {
    name: "access-policy",
    path: "/access-policy",
    readySelector:
      '[data-testid="console-access-policy-ready"], [data-testid="console-access-policy-error"], [data-testid="console-auth-required"], [data-testid="console-missing-env"]',
  },
] as const;

async function waitForReadyMarker(page: Page, selector: string) {
  const visible = page.locator(selector).filter({ visible: true });
  await expect(visible).toHaveCount(1);
  await expect(visible).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

async function setPortalLocaleCookie(page: Page, locale: "en" | "ar") {
  const origin = new URL(portalBaseUrl).origin;
  await page.context().addCookies([
    {
      name: PORTAL_LOCALE_COOKIE,
      value: locale,
      url: origin,
      sameSite: "Lax",
    },
  ]);
}

for (const locale of ["en", "ar"] as const) {
  const dir: TextDirection = locale === "ar" ? "rtl" : "ltr";

  test(`portal ${locale} (${dir}) routes meet WCAG 2.2 AA, RTL direction, focus, and reflow regressions`, async ({
    page,
  }) => {
    await setPortalLocaleCookie(page, locale);

    for (const route of PORTAL_ROUTES) {
      for (const viewport of VIEWPORTS) {
        const context = `portal/${route.name}/${locale}/${viewport.id}`;
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.goto(`${portalBaseUrl}${route.path}`);
        await waitForReadyMarker(page, route.readySelector);
        await expectDocumentLocaleAndDirection(page, { locale, dir }, context);
        await expectNoHorizontalOverflow(page, context);
        await expectWcag22AA(page, context);
        const isMissingEnv = (await page.getByTestId("portal-missing-env").count()) > 0;
        if (!isMissingEnv) {
          await expectMinInteractiveTargets(
            page,
            'header button, header a[href], main button, main a[href], main input:not([type="hidden"])',
            MIN_WCAG_TARGET_PX,
            `${context} targets`,
          );
          if (viewport.width === 1440) {
            await expectKeyboardFocusVisible(page, context, { maxStops: 6, minStops: 1 });
          }
        }
      }
    }
  });
}

test("portal language switch toggles server-rendered LTR and RTL direction", async ({ page }) => {
  await setPortalLocaleCookie(page, "en");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${portalBaseUrl}/tracking`);
  await waitForReadyMarker(page, PORTAL_ROUTES[1].readySelector);
  await expectDocumentLocaleAndDirection(page, { locale: "en", dir: "ltr" }, "portal/switch/en");

  const switcher = page.getByTestId("portal-language-switch");
  if ((await switcher.count()) > 0 && (await switcher.first().isVisible())) {
    await expect(switcher.first()).toHaveAttribute("lang", "ar");
    await switcher.first().click();
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await waitForReadyMarker(page, PORTAL_ROUTES[1].readySelector);
    await expectDocumentLocaleAndDirection(page, { locale: "ar", dir: "rtl" }, "portal/switch/ar");
    await expect(page.getByTestId("portal-language-switch").first()).toHaveAttribute("lang", "en");
    await expectNoHorizontalOverflow(page, "portal/switch/ar");
  }
});

test("legacy console routes meet WCAG 2.2 AA, keyboard focus, and RTL reflow resilience", async ({
  page,
}) => {
  for (const route of LEGACY_CONSOLE_ROUTES) {
    for (const viewport of VIEWPORTS) {
      const context = `console-legacy/${route.name}/${viewport.id}`;
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(`${consoleBaseUrl}${route.path}`);
      await waitForReadyMarker(page, route.readySelector);
      await expectNoHorizontalOverflow(page, `${context}/default`);
      await expectWcag22AA(page, context);
      const isMissingEnv = (await page.getByTestId("console-missing-env").count()) > 0;
      if (!isMissingEnv) {
        await expectMinInteractiveTargets(
          page,
          'button, a[href], input:not([type="hidden"])',
          MIN_WCAG_TARGET_PX,
          `${context} targets`,
        );
        if (viewport.width === 1440) {
          await expectKeyboardFocusVisible(page, context, { maxStops: 6, minStops: 1 });
        }
      }

      // Verify legacy console shell remains overflow-free when rendered in RTL direction.
      await page.evaluate(() => {
        document.documentElement.dir = "rtl";
      });
      await expectNoHorizontalOverflow(page, `${context}/rtl`);
    }
  }
});
