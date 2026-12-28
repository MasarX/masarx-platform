import { test, expect, type Page } from "@playwright/test";
import {
  LANDING_CONTACT_ENDPOINT_MOCK,
  LANDING_CONTACT_ROUTE,
  LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
  LANDING_TENANT_SIGNUP_ROUTE,
  LANDING_TURNSTILE_DUMMY_TOKEN,
  mockTurnstile,
  patchRuntimeConfig,
  routePayload,
} from "./helpers";

async function fillTenantSignupForm(page: Page) {
  const form = page.locator("[data-contact-form]");
  await expect(form).toBeVisible();
  await form.locator('input[name="full_name"]').fill("Tenant Reviewer");
  await form.locator('input[name="email"]').fill("ops@example.com");
  await form.locator('input[name="organization_name"]').fill("MasarX Tenant Co");
  await form.locator('input[name="website_url"]').fill("https://tenant.example.com");
  await form.locator('select[name="volume"]').selectOption("10k-60k");
  await form.locator('input[name="role"]').fill("Operations");
  await form.locator('textarea[name="notes"]').fill("Needs tenant onboarding with API intake.");
}

test.describe("landing tenant signup intake", () => {
  test("uses local Turnstile dummy token for loopback tenant signup browser QA", async ({ page }) => {
    await patchRuntimeConfig(page, {
      tenantSignupEndpoint: LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
      turnstileSiteKey: "1x00000000000000000000AA",
    });
    await mockTurnstile(page, LANDING_TURNSTILE_DUMMY_TOKEN);
    await page.route(LANDING_TENANT_SIGNUP_ROUTE, async (route) => {
      const body = route.request().postDataJSON();
      expect(body.turnstile_token).toBe(LANDING_TURNSTILE_DUMMY_TOKEN);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, request_id: "tsr-local-turnstile" }),
      });
    });

    await page.goto("/?motion=off");
    await fillTenantSignupForm(page);
    await expect(page.locator('[data-contact-form] input[name="cf-turnstile-response"]')).toHaveValue(LANDING_TURNSTILE_DUMMY_TOKEN);

    await page.locator("[data-contact-form]").locator("[data-tenant-signup-submit]").click();

    await expect(page.locator("[data-tenant-signup-status]")).toContainText("under review");
    await expect(page.locator("[data-tenant-signup-status]")).toContainText("Reference: tsr-local-turnstile");
  });

  test("submits organization signup to the dedicated tenant intake endpoint", async ({ page }) => {
    await patchRuntimeConfig(page, {
      contactEndpoint: LANDING_CONTACT_ENDPOINT_MOCK,
      tenantSignupEndpoint: LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });
    await page.route(LANDING_TENANT_SIGNUP_ROUTE, routePayload({ ok: true, request_id: "tsr-e2e" }, 200));

    await page.goto("/?motion=off");
    await fillTenantSignupForm(page);

    const responsePromise = page.waitForResponse((response) =>
      response.url().includes(LANDING_TENANT_SIGNUP_ENDPOINT_MOCK),
    );
    await page.locator("[data-contact-form]").locator("[data-tenant-signup-submit]").click();
    const response = await responsePromise;
    const requestPayload = JSON.parse(response.request().postData() || "{}");

    expect(response.ok()).toBeTruthy();
    expect(response.url()).toContain(LANDING_TENANT_SIGNUP_ENDPOINT_MOCK);
    expect(requestPayload).toMatchObject({
      email: "ops@example.com",
      full_name: "Tenant Reviewer",
      organization_name: "MasarX Tenant Co",
      company: "MasarX Tenant Co",
      website_url: "https://tenant.example.com",
      volume: "10k-60k",
      role: "Operations",
      locale: "en",
    });
    expect(requestPayload.marketing).toMatchObject({
      monthly_volume: "10k-60k",
      role: "Operations",
    });
    await expect(page.locator("[data-tenant-signup-status]")).toContainText("under review");
    await expect(page.locator("[data-tenant-signup-status]")).toContainText("Reference: tsr-e2e");
  });

  test("keeps tenant signup single-flight until it receives the request reference", async ({ page }) => {
    let signupCalls = 0;
    let contactCalls = 0;
    let release = () => {};
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const requestId = "tsr-submit-guard";
    await patchRuntimeConfig(page, {
      contactEndpoint: LANDING_CONTACT_ENDPOINT_MOCK,
      tenantSignupEndpoint: LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });
    await page.route(LANDING_CONTACT_ROUTE, async (route) => {
      contactCalls += 1;
      await routePayload({ ok: true }, 200)(route);
    });
    await page.route(LANDING_TENANT_SIGNUP_ROUTE, async (route) => {
      signupCalls += 1;
      await pending;
      await routePayload({ ok: true, request_id: requestId }, 200)(route);
    });
    await page.goto("/?motion=off");
    await fillTenantSignupForm(page);
    const submit = page.locator("[data-tenant-signup-submit]");
    try {
      await submit.click();
      await expect(submit).toBeDisabled();
      await expect.poll(() => signupCalls).toBe(1);
      await page.locator("[data-contact-form]").evaluate((form) => (form as HTMLFormElement).requestSubmit());
    } finally {
      release();
    }
    await expect(page.locator("[data-tenant-signup-status]")).toContainText(requestId);
    await expect(submit).toBeEnabled();
    expect(signupCalls).toBe(1);
    expect(contactCalls).toBe(0);
  });

  test("shows Arabic request reference after tenant signup success", async ({ page }) => {
    await patchRuntimeConfig(page, {
      tenantSignupEndpoint: LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });
    await page.route(LANDING_TENANT_SIGNUP_ROUTE, routePayload({ ok: true, request_id: "tsr-arabic" }, 200));

    await page.goto("/ar?motion=off");
    await fillTenantSignupForm(page);
    await page.locator("[data-contact-form]").locator("[data-tenant-signup-submit]").click();

    await expect(page.locator("[data-tenant-signup-status]")).toContainText("قيد المراجعة");
    await expect(page.locator("[data-tenant-signup-status]")).toContainText("رقم المرجع: tsr-arabic");
  });

  test("submits Arabic and long tenant signup values without losing backend request reference", async ({ page }) => {
    await patchRuntimeConfig(page, {
      tenantSignupEndpoint: LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });
    await page.route(LANDING_TENANT_SIGNUP_ROUTE, routePayload({ ok: true, request_id: "tsr-arabic-long" }, 200));

    await page.goto("/ar?motion=off");
    const form = page.locator("[data-contact-form]");
    await expect(form).toBeVisible();
    await form.locator('input[name="full_name"]').fill("أحمد المشرف الأول للعمليات");
    await form.locator('input[name="email"]').fill("arabic.ops@example.com");
    await form
      .locator('input[name="organization_name"]')
      .fill("شركة الاختبار الدولية للخدمات اللوجستية ذات الاسم الطويل جدا");
    await form.locator('input[name="website_url"]').fill("https://tenant-ar.example.com");
    await form.locator('select[name="volume"]').selectOption("10k-60k");
    await form.locator('input[name="role"]').fill("مدير العمليات");
    await form.locator('textarea[name="notes"]').fill("نحتاج إلى إعداد المستأجر مع استقبال API وwebhook.");

    const responsePromise = page.waitForResponse((response) =>
      response.url().includes(LANDING_TENANT_SIGNUP_ENDPOINT_MOCK),
    );
    await form.locator("[data-tenant-signup-submit]").click();
    const response = await responsePromise;
    const requestPayload = JSON.parse(response.request().postData() || "{}");

    expect(requestPayload).toMatchObject({
      email: "arabic.ops@example.com",
      full_name: "أحمد المشرف الأول للعمليات",
      organization_name: "شركة الاختبار الدولية للخدمات اللوجستية ذات الاسم الطويل جدا",
      company: "شركة الاختبار الدولية للخدمات اللوجستية ذات الاسم الطويل جدا",
      website_url: "https://tenant-ar.example.com",
      volume: "10k-60k",
      role: "مدير العمليات",
      locale: "ar",
    });
    expect(requestPayload.notes).toContain("webhook");
    expect(requestPayload.marketing).toMatchObject({
      monthly_volume: "10k-60k",
      role: "مدير العمليات",
    });
    await expect(page.locator("[data-tenant-signup-status]")).toContainText("رقم المرجع: tsr-arabic-long");
  });

  test("repeat tenant signup shows neutral under-review status with the backend request reference", async ({ page }) => {
    await patchRuntimeConfig(page, {
      tenantSignupEndpoint: LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });
    await page.route(
      LANDING_TENANT_SIGNUP_ROUTE,
      routePayload({ ok: true, status: "pending", queue_status: "pending", request_id: "tsr-deduped" }, 200),
    );

    await page.goto("/?motion=off");
    await fillTenantSignupForm(page);
    await page.locator("[data-contact-form]").locator("[data-tenant-signup-submit]").click();

    await expect(page.locator("[data-tenant-signup-status]")).toContainText("under review");
    await expect(page.locator("[data-tenant-signup-status]")).toContainText("Reference: tsr-deduped");
  });

  test("fails closed when tenant signup success omits request reference", async ({ page }) => {
    await patchRuntimeConfig(page, {
      tenantSignupEndpoint: LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });
    await page.route(LANDING_TENANT_SIGNUP_ROUTE, routePayload({ ok: true }, 200));

    await page.goto("/?motion=off");
    await fillTenantSignupForm(page);
    await page.locator("[data-contact-form]").locator("[data-tenant-signup-submit]").click();

    await expect(page.locator("[data-tenant-signup-status]")).toContainText("Something went wrong. Please try again.");
    await expect(page.locator("[data-tenant-signup-status]")).not.toContainText("Reference:");
    await expect(page.locator('[data-contact-form] input[name="email"]')).toHaveValue("ops@example.com");
  });

  test("fails closed when tenant signup endpoint is missing", async ({ page }) => {
    let contactHits = 0;
    await patchRuntimeConfig(page, {
      contactEndpoint: LANDING_CONTACT_ENDPOINT_MOCK,
      tenantSignupEndpoint: "",
      turnstileSiteKey: "",
    });
    await page.route(LANDING_CONTACT_ROUTE, async (route) => {
      contactHits += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    });

    await page.goto("/?motion=off");
    await fillTenantSignupForm(page);
    await page.locator("[data-contact-form]").locator("[data-tenant-signup-submit]").click();

    await expect(page.locator("[data-tenant-signup-status]")).toContainText(
      "Organization signup is temporarily unavailable.",
    );
    expect(contactHits).toBe(0);
  });

  test("maps tenant intake validation and throttling errors", async ({ page }) => {
    await patchRuntimeConfig(page, {
      tenantSignupEndpoint: LANDING_TENANT_SIGNUP_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });

    const cases = [
      { code: "invalid_email", expected: "Please enter a valid email." },
      { code: "rate_limited", expected: "Too many requests. Please wait and try again." },
      { code: "public_intake_not_allowed", expected: "Requests are temporarily disabled." },
    ];

    for (const testCase of cases) {
      await page.unroute(LANDING_TENANT_SIGNUP_ROUTE);
      await page.route(
        LANDING_TENANT_SIGNUP_ROUTE,
        routePayload({ ok: false, error: { code: testCase.code } }, 400),
      );

      await page.goto("/?motion=off");
      await fillTenantSignupForm(page);
      await page.locator("[data-contact-form]").locator("[data-tenant-signup-submit]").click();

      await expect(page.locator("[data-tenant-signup-status]")).toContainText(testCase.expected);
    }
  });
});
