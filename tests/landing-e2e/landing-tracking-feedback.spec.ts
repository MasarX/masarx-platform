import { expect, test } from "@playwright/test";
import {
  LANDING_TRACKING_ENDPOINT_MOCK,
  mockTrackingEndpoint,
  patchRuntimeConfig,
  routePayload,
} from "./helpers";

const SESSION_KEY = "masarx_tracking_session_v1";
const SUBMITTED_AT = "2026-12-16T14:30:00Z";

function sessionPayload(feedback: Record<string, unknown>) {
  return {
    ok: true,
    tracking: {
      feedback,
      shipment: { tracking_number: "TRK-2026-0408", status: "delivered", service_type: "standard" },
      timeline: [],
      actions: {},
      live_delivery: null,
    },
  };
}

const arabic = (value: number) => new Intl.NumberFormat("ar").format(value);

const LOCALES = [
  {
    path: "/track/?motion=off",
    lang: "en",
    dir: "ltr",
    legend: "How was your delivery?",
    starThree: "3 stars: Okay",
    starFour: "4 stars: Good",
    commentLabel: "Comment (optional)",
    comment: "Friendly driver, right on time.",
    submit: "Send feedback",
    thanks: "Thank you. Your feedback was sent.",
    doneTitle: "Your rating",
    doneRating: "4 out of 5",
  },
  {
    path: "/ar/track/?motion=off",
    lang: "ar",
    dir: "rtl",
    legend: "كيف كانت تجربة التوصيل؟",
    starThree: `${arabic(3)} نجوم: مقبول`,
    starFour: `${arabic(4)} نجوم: جيد`,
    commentLabel: "تعليق (اختياري)",
    comment: "سائق لطيف ووصل في الوقت.",
    submit: "أرسل التقييم",
    thanks: "شكرًا لك. تم إرسال تقييمك.",
    doneTitle: "تقييمك",
    doneRating: `${arabic(4)} من ${arabic(5)}`,
  },
] as const;

test.describe("landing tracking delivery feedback", () => {
  test("rates a delivered shipment with stars and a comment in EN and AR", async ({ page }) => {
    const sent: unknown[] = [];
    await patchRuntimeConfig(page, { trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK, turnstileSiteKey: "" });
    await page.addInitScript((key) => window.sessionStorage.setItem(key, "sess-feedback-408"), SESSION_KEY);
    await mockTrackingEndpoint(page, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/session")) {
        await routePayload(sessionPayload({ can_submit: true, submitted: null }))(route);
        return;
      }
      if (url.pathname.endsWith("/feedback")) {
        const body = route.request().postDataJSON();
        sent.push(body);
        await routePayload({ ok: true, feedback_id: "fb-408", rating: body.rating, created_at: SUBMITTED_AT })(route);
        return;
      }
      await routePayload({ ok: false, error: { code: "not_found" } }, 404)(route);
    });

    for (const locale of LOCALES) {
      await page.goto(locale.path);
      await expect(page.locator("html")).toHaveAttribute("lang", locale.lang);
      await expect(page.locator("html")).toHaveAttribute("dir", locale.dir);
      const card = page.locator("[data-track-feedback]");
      await expect(card).toBeVisible();
      const group = card.getByRole("radiogroup", { name: locale.legend });
      await expect(group.getByRole("radio")).toHaveCount(5);

      // Pick three stars, then move to four with the keyboard.
      await group.getByRole("radio", { name: locale.starThree }).check();
      await page.keyboard.press("ArrowDown");
      const four = group.getByRole("radio", { name: locale.starFour });
      await expect(four).toBeChecked();
      await expect(four).toBeFocused();
      const box = await four.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(24);
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(24);

      await card.getByRole("textbox", { name: locale.commentLabel }).fill(`  ${locale.comment}  `);
      await card.getByRole("button", { name: locale.submit }).click();

      const status = card.getByRole("status");
      await expect(status).toHaveCount(1);
      await expect(status).toContainText(locale.thanks);
      await expect(card.getByRole("heading", { name: locale.doneTitle })).toBeFocused();
      await expect(card.locator("[data-track-feedback-form]")).toBeHidden();
      await expect(card.locator("[data-track-feedback-done-rating]")).toHaveText(locale.doneRating);
      await expect(card.locator("[data-track-feedback-done-comment] bdi")).toHaveText(locale.comment);
      await expect(card).not.toContainText(/track_feedback_|already_submitted|not_delivered/);
    }

    expect(sent).toEqual(Array(2).fill(null).map((_, index) => ({
      session_token: "sess-feedback-408",
      rating: 4,
      comment: LOCALES[index].comment,
    })));
  });

  test("shows a rating already given as read-only in EN and AR", async ({ page }) => {
    let feedbackCalls = 0;
    await patchRuntimeConfig(page, { trackingEndpoint: LANDING_TRACKING_ENDPOINT_MOCK, turnstileSiteKey: "" });
    await page.addInitScript((key) => window.sessionStorage.setItem(key, "sess-feedback-408"), SESSION_KEY);
    await mockTrackingEndpoint(page, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith("/session")) {
        await routePayload(sessionPayload({
          can_submit: false,
          submitted: { rating: 5, comment: "Great service", submitted_at: SUBMITTED_AT },
        }))(route);
        return;
      }
      if (url.pathname.endsWith("/feedback")) feedbackCalls += 1;
      await routePayload({ ok: false, error: { code: "not_found" } }, 404)(route);
    });

    for (const locale of LOCALES) {
      await page.goto(locale.path);
      const card = page.locator("[data-track-feedback]");
      await expect(card).toBeVisible();
      await expect(card.getByRole("heading", { name: locale.doneTitle })).toBeVisible();
      await expect(card.getByRole("radiogroup")).toHaveCount(0);
      await expect(card.getByRole("button", { name: locale.submit })).toBeHidden();
      await expect(card.locator("[data-track-feedback-done-glyphs]")).toHaveText("★★★★★");
      await expect(card.locator("[data-track-feedback-done-rating]")).toHaveText(
        locale.lang === "ar" ? `${arabic(5)} من ${arabic(5)}` : "5 out of 5",
      );
      await expect(card.locator("[data-track-feedback-done-comment] bdi")).toHaveText("Great service");
      // The page formats in the browser's own time zone, so the expectation is computed there too.
      const time = await page.evaluate(([lang, at]) => new Intl.DateTimeFormat(lang, {
        year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      }).format(new Date(at)), [locale.lang, SUBMITTED_AT] as const);
      await expect(card.locator("[data-track-feedback-done-time] bdi")).toHaveText(time);
    }
    expect(feedbackCalls).toBe(0);
  });
});
