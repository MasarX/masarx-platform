import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const loopbackHost = "127.0.0.1";
const devOrigin = "https://dev.example.invalid";
const mimeTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};

const routes = [
  { route: "/", scope: "[data-home-view]", hiddenForm: "[data-driver-documents-form]", visibleForm: "[data-contact-form]" },
  ...["/drivers/", "/drivers/apply/", "/drivers/status/"].map((route) => ({
    route,
    scope: "#drivers",
    hiddenForm: "[data-driver-documents-form]",
    visibleForm: "[data-driver-status-form]",
  })),
  { route: "/track/", scope: "main", hiddenForm: "[data-track-option-form]", visibleForm: "[data-track-lookup-form]" },
];

let tmpDir: string | undefined;
let server: http.Server | undefined;
let baseUrl: string;

test.beforeAll(async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "landing-dev-e2e-"));
  tmpDir = out;
  const result = spawnSync(process.execPath, ["scripts/frontend/build-landing.js", "--out", out], {
    cwd: path.resolve(__dirname, "../.."),
    env: {
      ...process.env,
      DEPLOY_ENV: "dev",
      ENV_FILE: "",
      LANDING_SITE_URL: "https://landing.example.invalid",
      NEXT_PUBLIC_SUPABASE_URL: devOrigin,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "",
      SUPABASE_ANON_KEY: "",
      LANDING_TURNSTILE_SITE_KEY: "",
      LANDING_CONTACT_ENDPOINT: `${devOrigin}/marketing-lead-intake`,
      LANDING_TENANT_SIGNUP_ENDPOINT: `${devOrigin}/tenant-signup-intake`,
      LANDING_DRIVER_SIGNUP_ENDPOINT: `${devOrigin}/signup`,
      LANDING_DRIVER_APPLICATION_STATUS_ENDPOINT: `${devOrigin}/status`,
      LANDING_DRIVER_APPLICATION_DOCUMENTS_ENDPOINT: `${devOrigin}/documents`,
      LANDING_TRACKING_ENDPOINT: `${devOrigin}/tracking`,
    },
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);

  server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", devOrigin);
    const assetPath = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
    const file = path.resolve(out, `.${assetPath}`);
    if (!file.startsWith(`${out}${path.sep}`) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      response.writeHead(404).end();
      return;
    }
    const contentType = mimeTypes[path.extname(file)] ?? "application/octet-stream";
    response.writeHead(200, { "Content-Type": contentType }).end(fs.readFileSync(file));
  });
  server.listen(0, loopbackHost);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Landing dev server did not bind a TCP port.");
  baseUrl = `http://${loopbackHost}:${address.port}`;
});

test.afterAll(async () => {
  try {
    const activeServer = server;
    if (activeServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        activeServer.close((error) => error ? reject(error) : resolve());
      });
    }
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

for (const [locale, expectedNotice] of [
  ["en", "Test environment: do not enter real personal data."],
  ["ar", "بيئة اختبار: لا تُدخل بيانات شخصية حقيقية."],
] as const) {
  test(`Landing dev form notices follow form visibility (${locale})`, async ({ page }) => {
    const externalRequests: string[] = [];
    await page.route((url) => url.origin !== baseUrl, (route) => {
      externalRequests.push(new URL(route.request().url()).origin);
      return route.abort();
    });

    for (const { route, scope, hiddenForm, visibleForm } of routes) {
      const localizedRoute = `${locale === "ar" ? "/ar" : ""}${route}`;
      await test.step(localizedRoute, async () => {
        const response = await page.goto(`${baseUrl}${localizedRoute}?motion=off`);
        expect(response?.ok()).toBe(true);
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.locator(`form${hiddenForm}[hidden]`)).toHaveCount(1);
        await expect(page.locator(`form${visibleForm}`)).toBeVisible();

        // Only one delivery change row opens at a time; open them all to reach every form.
        await page.locator("details:has(form)").evaluateAll((rows) => {
          for (const row of rows) {
            row.removeAttribute("name");
            row.setAttribute("open", "");
          }
        });
        // Open hidden ancestor panels so the form's own hidden state controls its notice.
        await page.locator("[hidden]:has(form[hidden])").evaluateAll((ancestors) => {
          for (const ancestor of ancestors) ancestor.removeAttribute("hidden");
        });

        for (const form of await page.locator(`${scope} form:not([method="get"])`).all()) {
          const wrapper = form.locator("xpath=parent::div");
          await expect(wrapper).toHaveClass(/\bdev-form-wrap\b/);
          const notice = wrapper.locator(":scope > p.dev-form-notice");
          await expect(notice).toHaveCount(1);
          const noticeId = await notice.evaluate((element) => element.id);
          expect(noticeId).toMatch(/^dev-form-notice-\d+$/);
          expect((await form.getAttribute("aria-describedby"))?.split(/\s+/)).toContain(noticeId);

          if (await form.evaluate((element) => element.hasAttribute("hidden"))) {
            await expect(notice).toBeHidden();
            await expect(wrapper).toHaveCSS("display", "none");
            await form.evaluate((element) => element.removeAttribute("hidden"));
            await expect(notice).toBeVisible();
            await expect(wrapper).not.toHaveCSS("display", "none");
            await expect(notice).toHaveText(expectedNotice);
            await form.evaluate((element) => element.setAttribute("hidden", ""));
            await expect(notice).toBeHidden();
          } else if (await form.evaluate((element) => !element.closest("[hidden]"))) {
            await expect(notice).toBeVisible();
          }
        }
      });
    }
    // Opening the address row draws its map, so map tiles are the one expected outside request.
    expect(externalRequests.filter((origin) => origin !== "https://tile.openstreetmap.org")).toEqual([]);
  });
}
