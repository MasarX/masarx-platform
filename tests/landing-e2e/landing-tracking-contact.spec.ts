import { expect, test, type Page } from "@playwright/test";
import {
  LANDING_TRACKING_ENDPOINT_MOCK,
  mockTrackingEndpoint,
  patchRuntimeConfig,
  routePayload,
  openTrackingChange,
} from "./helpers";

// #412: a verified tracking session can message support, or send a masked in-app message to the
// courier while the shipment is out for delivery, in EN and AR (RTL). No phone number, courier or
// run identifier reaches the page, and each form announces its result from its own status region.

const SESSION_KEY = "masarx_tracking_session_v1";
const SESSION_TOKEN = "sess-contact-412";
const CASE_ID = "7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RAW = /track_contact_|no_active_courier|rate_limited|courier_message|contact_support|in_app|driver|route_run/;

function sessionPayload(canMessageCourier: boolean) {
  return {
    ok: true,
    tracking: {
      contact: { can_contact_support: true, can_message_courier: canMessageCourier, support_case_open: false },
      feedback: { can_submit: false, submitted: null },
      shipment: { tracking_number: "TRK-2026-0412", status: "out_for_delivery", service_type: "standard" },
      timeline: [],
      actions: {},
      live_delivery: null,
    },
  };
}

const LOCALES = [
  {
    path: "/track/?motion=off",
    lang: "en",
    dir: "ltr",
    title: "Send a message",
    legend: "Who do you want to contact?",
    support: "Support team",
    courier: "Courier",
    subject: "Subject (optional)",
    message: "Message",
    sendSupport: "Send to support",
    sendCourier: "Send to courier",
    sentSupport: "Your message was sent to our support team.",
    sentCourier: "Your message was sent to the courier. Your phone number stays private.",
    reference: "Reference: 3D4E5F",
    noCourierTitle: "The courier cannot take messages now",
    supportText: "Where is my parcel?",
    courierText: "Please leave it with the guard.",
  },
  {
    path: "/ar/track/?motion=off",
    lang: "ar",
    dir: "rtl",
    title: "إرسال رسالة",
    legend: "بمن تريد التواصل؟",
    support: "فريق الدعم",
    courier: "المندوب",
    subject: "الموضوع (اختياري)",
    message: "الرسالة",
    sendSupport: "أرسل إلى الدعم",
    sendCourier: "أرسل إلى المندوب",
    sentSupport: "تم إرسال رسالتك إلى فريق الدعم.",
    sentCourier: "تم إرسال رسالتك إلى المندوب. يبقى رقم هاتفك خاصًا.",
    reference: "رقم المرجع: 3D4E5F",
    noCourierTitle: "لا يمكن للمندوب استقبال الرسائل الآن",
    supportText: "أين شحنتي؟",
    courierText: "اتركها عند الحارس من فضلك.",
  },
] as const;

async function openWithMock(page: Page, canMessageCourier: boolean, contact: (body: Record<string, unknown>) => { status: number; body: unknown }) {
  const sent: Array<Record<string, unknown>> = [];
  await patchRuntimeConfig(page, { trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK, turnstileSiteKey: "" });
  await page.addInitScript(([key, token]) => window.sessionStorage.setItem(key, token), [SESSION_KEY, SESSION_TOKEN] as const);
  await mockTrackingEndpoint(page, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/session")) {
      await routePayload(sessionPayload(canMessageCourier))(route);
      return;
    }
    if (url.pathname.endsWith("/contact")) {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      sent.push(body);
      const reply = contact(body);
      await routePayload(reply.body, reply.status)(route);
      return;
    }
    await routePayload({ ok: false, error: { code: "not_found" } }, 404)(route);
  });
  return sent;
}

test.describe("landing tracking contact", () => {
  test("sends a support message and a masked courier message in EN and AR", async ({ page }) => {
    const sent = await openWithMock(page, true, (body) => ({
      status: 200,
      body: body.target === "courier"
        ? { ok: true, target: "courier", message_id: "m-2", created_at: "2026-12-17T09:00:00Z", masked_channel: "in_app" }
        : { ok: true, target: "support", support_case_id: CASE_ID, message_id: "m-1", created_at: "2026-12-17T09:00:00Z" },
    }));

    for (const locale of LOCALES) {
      await page.goto(locale.path);
      await expect(page.locator("html")).toHaveAttribute("lang", locale.lang);
      await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
      const card = page.locator("[data-track-contact]");
      await expect(card).toBeVisible();
      await openTrackingChange(page, "contact");
      await expect(card.getByRole("heading", { name: locale.title })).toBeVisible();
      const group = card.getByRole("radiogroup", { name: locale.legend });
      const support = group.getByRole("radio", { name: locale.support });
      const courier = group.getByRole("radio", { name: locale.courier });
      await expect(support).toBeChecked();
      await expect(courier).toBeEnabled();
      for (const option of [support, courier]) {
        const box = await option.locator("xpath=ancestor::label[1]").boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);
        expect(box?.width ?? 0).toBeGreaterThanOrEqual(24);
      }

      // Support: the subject is offered and the case reference is short, never the full identifier.
      await card.getByRole("textbox", { name: locale.subject }).fill("  Late  ");
      await card.getByRole("textbox", { name: locale.message }).fill(`  ${locale.supportText}  `);
      await card.getByRole("button", { name: locale.sendSupport }).click();
      const status = card.getByRole("status");
      await expect(status).toHaveCount(1);
      await expect(status).toContainText(locale.sentSupport);
      await expect(status).toContainText(locale.reference);
      await expect(card.getByRole("textbox", { name: locale.message })).toHaveValue("");

      // Courier: no subject field, and the receipt never shows a phone number or identifier.
      await courier.check();
      await expect(card.getByRole("textbox", { name: locale.subject })).toBeHidden();
      await card.getByRole("textbox", { name: locale.message }).fill(locale.courierText);
      await card.getByRole("button", { name: locale.sendCourier }).click();
      await expect(status).toHaveText(locale.sentCourier);
      await expect(card).not.toContainText(UUID);
      await expect(card).not.toContainText(RAW);
      await expect(card).not.toContainText(/\+?\d[\d\s-]{7,}\d/);

      // WCAG 4.1.3: every form on the page keeps a live status region.
      const silent = await page.evaluate(() => [...document.querySelectorAll("form")]
        .filter((form) => !form.querySelector('[aria-live="polite"], [aria-live="assertive"], [role="status"], [role="alert"], [role="log"]'))
        .map((form) => [...form.attributes].find((a) => a.name.startsWith("data-"))?.name || "form"));
      expect(silent).toEqual([]);
    }

    expect(sent).toEqual(LOCALES.flatMap((locale) => [
      { session_token: SESSION_TOKEN, target: "support", message: locale.supportText, subject: "Late" },
      { session_token: SESSION_TOKEN, target: "courier", message: locale.courierText },
    ]));
  });

  test("closes the courier option when the courier is no longer active in EN and AR", async ({ page }) => {
    const sent = await openWithMock(page, true, () => ({ status: 409, body: { ok: false, error: { code: "no_active_courier" } } }));

    for (const locale of LOCALES) {
      await page.goto(locale.path);
      const card = page.locator("[data-track-contact]");
      await expect(card).toBeVisible();
      await openTrackingChange(page, "contact");
      const courier = card.getByRole("radio", { name: locale.courier });
      await courier.check();
      await card.getByRole("textbox", { name: locale.message }).fill(locale.courierText);
      await card.getByRole("button", { name: locale.sendCourier }).click();

      const status = card.getByRole("status");
      await expect(status).toContainText(locale.noCourierTitle);
      await expect(courier).toBeDisabled();
      await expect(card.getByRole("radio", { name: locale.support })).toBeChecked();
      await expect(card.getByRole("button", { name: locale.sendSupport })).toBeEnabled();
      await expect(card.getByRole("textbox", { name: locale.message })).toHaveValue(locale.courierText);
      await expect(card).not.toContainText(RAW);
    }
    expect(sent).toHaveLength(2);
  });

  test("explains that courier messages open when the shipment is out for delivery", async ({ page }) => {
    await openWithMock(page, false, () => ({ status: 500, body: { ok: false } }));
    await page.goto("/track/?motion=off");
    const card = page.locator("[data-track-contact]");
    await expect(card).toBeVisible();
    await openTrackingChange(page, "contact");
    await expect(card.getByRole("radio", { name: /Courier/ })).toBeDisabled();
    await expect(card).toContainText("Available while your shipment is out for delivery.");
  });
});
