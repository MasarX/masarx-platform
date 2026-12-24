import { expect, test, type Page } from "@playwright/test";
import {
  LANDING_TRACKING_ENDPOINT_MOCK,
  mockTrackingEndpoint,
  patchRuntimeConfig,
  routePayload,
} from "./helpers";

const SESSION_KEY = "masarx_tracking_session_v1";
const SESSION_TOKEN = "sess-home-safe-410";

type SentRequest = { method: string; path: string; body: unknown };

const LOCALES = {
  en: {
    path: "/track/?motion=off",
    dir: "ltr",
    legend: "How should we deliver?",
    home: /^Home delivery/,
    safePlace: /^Leave in a safe place/,
    placeLegend: "Where should we leave it?",
    reception: "Building reception",
    neighbour: "With a neighbour",
    other: "Somewhere else",
    instruction: "Describe the place",
    consent: "I agree the parcel is left without a signature.",
    consentRequired: "Agree to leaving the parcel without a signature first.",
    submit: "Send request",
    appliedBadge: "Applied",
    appliedText: "The tenant policy allowed this change immediately, so the shipment was updated right away.",
    appliedStatus: "Change applied. The shipment details below are already updated.",
    pendingBadge: "Sent for review",
    pendingText: "The request is queued for operator review before any shipment update is applied.",
    pendingStatus: "Request sent for review. The operations team will decide it shortly.",
  },
  ar: {
    path: "/ar/track/?motion=off",
    dir: "rtl",
    legend: "كيف نوصل شحنتك؟",
    home: /^التوصيل إلى المنزل/,
    safePlace: /^اتركها في مكان آمن/,
    placeLegend: "أين نترك الشحنة؟",
    reception: "مكتب الاستقبال",
    neighbour: "مع الجار",
    other: "مكان آخر",
    instruction: "صف المكان",
    consent: "أوافق على ترك الشحنة دون توقيع.",
    consentRequired: "وافق أولاً على ترك الشحنة دون توقيع.",
    submit: "أرسل الطلب",
    appliedBadge: "تم التطبيق",
    appliedText: "سمحت سياسة الجهة بهذا التغيير مباشرة، لذلك تم تحديث الشحنة فورًا.",
    appliedStatus: "تم تطبيق التغيير. تفاصيل الشحنة بالأسفل محدثة بالفعل.",
    pendingBadge: "أُرسل للمراجعة",
    pendingText: "تم وضع الطلب في قائمة مراجعة المشغلين قبل تطبيق أي تحديث على الشحنة.",
    pendingStatus: "تم إرسال الطلب للمراجعة. سيقوم فريق العمليات بحسمه قريبًا.",
  },
} as const;

type Lang = keyof typeof LOCALES;

function sessionPayload() {
  return {
    ok: true,
    tracking: {
      shipment: { tracking_number: "TRK-2026-0410", status: "in_transit", service_type: "delivery" },
      timeline: [],
      actions: {},
      live_delivery: null,
    },
  };
}

function optionsPayload() {
  const hours = { timezone: "UTC", opens_at: "09:00", closes_at: "21:00" };
  return {
    ok: true,
    delivery_options: {
      changes_open: true,
      choices: ["home_delivery", "branch_pickup", "safe_place"],
      branches: [
        { id: "branch-a", name: "Branch A", address: { formatted: "1 Example St" }, opening_hours: hours, distance_km: 2.1 },
      ],
      safe_place: { places: ["reception", "neighbour", "other"], consent_copy: null },
    },
  };
}

// Opens the verified tracking session in one language and records every outgoing change request.
async function openOptionsCard(page: Page, lang: Lang, outcome: "applied" | "pending_review") {
  const sent: SentRequest[] = [];
  await patchRuntimeConfig(page, {
    trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK,
    turnstileSiteKey: "",
  });
  await page.addInitScript(([key, token]) => window.sessionStorage.setItem(key, token), [SESSION_KEY, SESSION_TOKEN]);
  await mockTrackingEndpoint(page, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/session")) {
      await routePayload(sessionPayload())(route);
      return;
    }
    if (url.pathname.endsWith("/options")) {
      await routePayload(optionsPayload())(route);
      return;
    }
    if (url.pathname.endsWith("/request")) {
      sent.push({ method: route.request().method(), path: url.pathname, body: route.request().postDataJSON() });
      await routePayload({ ok: true, outcome })(route);
      return;
    }
    await routePayload({ ok: false, error: { code: "not_found" } }, 404)(route);
  });

  const copy = LOCALES[lang];
  await page.goto(copy.path);
  await expect(page.locator("html")).toHaveAttribute("lang", lang);
  await expect(page.locator("html")).toHaveAttribute("dir", copy.dir);
  const card = page.locator("[data-track-option]");
  await expect(card).toBeVisible();
  const group = card.getByRole("radiogroup", { name: copy.legend });
  await expect(group.getByRole("radio")).toHaveCount(3);
  const status = card.locator("[data-track-option-status]");
  await expect(status).toHaveAttribute("aria-live", "polite");
  await expect(status).toHaveText("");
  return { sent, copy, card, group, status };
}

function expectedRequest(payload: Record<string, unknown>): SentRequest {
  return {
    method: "POST",
    path: `${LANDING_TRACKING_ENDPOINT_MOCK}/request`,
    body: { session_token: SESSION_TOKEN, request_type: "delivery_option", payload },
  };
}

async function expectConfirmation(page: Page, badge: string, text: string) {
  const banner = page.locator("[data-track-request-banner]");
  await expect(banner).toBeVisible();
  await expect(banner.locator("[data-track-request-banner-badge]")).toHaveText(badge);
  await expect(banner.locator("[data-track-request-banner-text]")).toHaveText(text);
}

test.describe("landing tracking home delivery and safe place options", () => {
  for (const lang of ["en", "ar"] as const) {
    test(`sends a home delivery request and confirms it (${lang})`, async ({ page }) => {
      const { sent, copy, card, group, status } = await openOptionsCard(page, lang, "applied");

      await group.getByRole("radio", { name: copy.home }).check();
      // Home delivery needs neither a branch nor a safe place, so both sections stay hidden.
      await expect(card.locator("[data-track-option-branch]")).toBeHidden();
      await expect(card.getByRole("radiogroup", { name: copy.placeLegend })).toBeHidden();
      await card.getByRole("button", { name: copy.submit }).click();

      await expectConfirmation(page, copy.appliedBadge, copy.appliedText);
      await expect(status).toHaveText(copy.appliedStatus);
      await expect(status).toHaveAttribute("aria-live", "polite");
      await expect(status).not.toHaveAttribute("role", "alert");
      await expect(status).toHaveClass(/is-success/);
      await expect(group.getByRole("radio", { name: copy.home })).not.toBeChecked();
      expect(sent).toEqual([expectedRequest({ option: "home_delivery" })]);
    });
  }

  test("sends a safe place request with an instruction and consent (en)", async ({ page }) => {
    const { sent, copy, card, group, status } = await openOptionsCard(page, "en", "pending_review");

    await group.getByRole("radio", { name: copy.safePlace }).check();
    const places = card.getByRole("radiogroup", { name: copy.placeLegend });
    await expect(places).toBeVisible();
    await expect(places.getByRole("radio")).toHaveCount(3);
    await places.getByRole("radio", { name: copy.other }).check();
    const instruction = card.getByRole("textbox", { name: copy.instruction });
    await expect(instruction).toBeVisible();
    await instruction.fill("  Side gate, blue door  ");
    await expect(card.locator("[data-track-option-counter]")).toHaveText(
      "24 / 120 characters. Operations checks this before it applies.",
    );

    // Without consent the page explains the missing step and sends nothing.
    const consent = card.getByRole("checkbox", { name: copy.consent });
    await card.getByRole("button", { name: copy.submit }).click();
    await expect(status).toHaveText(copy.consentRequired);
    await expect(status).toHaveAttribute("role", "alert");
    await expect(consent).toHaveAttribute("aria-invalid", "true");
    await expect(consent).toHaveAttribute("aria-describedby", "track-option-status");
    await expect(consent).toBeFocused();
    expect(sent).toEqual([]);

    await consent.check();
    await expect(status).not.toHaveAttribute("role", "alert");
    await expect(status).toHaveAttribute("aria-live", "polite");
    await expect(consent).not.toHaveAttribute("aria-invalid", "true");
    await card.getByRole("button", { name: copy.submit }).click();

    await expectConfirmation(page, copy.pendingBadge, copy.pendingText);
    await expect(status).toHaveText(copy.pendingStatus);
    await expect(status).toHaveAttribute("aria-live", "polite");
    await expect(status).toHaveClass(/is-success/);
    expect(sent).toEqual([
      expectedRequest({ option: "safe_place", place: "other", instruction: "Side gate, blue door", consent: true }),
    ]);
  });

  test("sends a safe place request with consent in RTL (ar)", async ({ page }) => {
    const { sent, copy, card, group, status } = await openOptionsCard(page, "ar", "pending_review");

    await group.getByRole("radio", { name: copy.safePlace }).check();
    const places = card.getByRole("radiogroup", { name: copy.placeLegend });
    await expect(places).toBeVisible();
    await expect(places.getByRole("radio")).toHaveCount(3);
    await places.getByRole("radio", { name: copy.neighbour }).check();
    // Only "somewhere else" asks for a description, so it is neither shown nor sent here.
    await expect(card.getByRole("textbox", { name: copy.instruction })).toBeHidden();

    const consent = card.getByRole("checkbox", { name: copy.consent });
    await card.getByRole("button", { name: copy.submit }).click();
    await expect(status).toHaveText(copy.consentRequired);
    await expect(status).toHaveAttribute("role", "alert");
    await expect(consent).toHaveAttribute("aria-invalid", "true");
    expect(sent).toEqual([]);

    await consent.check();
    await expect(status).toHaveAttribute("aria-live", "polite");
    await card.getByRole("button", { name: copy.submit }).click();

    await expectConfirmation(page, copy.pendingBadge, copy.pendingText);
    await expect(status).toHaveText(copy.pendingStatus);
    await expect(status).toHaveAttribute("aria-live", "polite");
    await expect(status).not.toHaveAttribute("role", "alert");
    await expect(status).toHaveClass(/is-success/);
    expect(sent).toEqual([expectedRequest({ option: "safe_place", place: "neighbour", consent: true })]);
  });
});
