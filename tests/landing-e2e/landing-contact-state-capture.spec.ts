import { type Locator, type Route, expect, test } from "@playwright/test";

import {
  captureFullPageIfEnabled,
  resolveEvidencePath,
} from "../e2e/utils/evidence";
import {
  LANDING_CONTACT_ENDPOINT_MOCK,
  LANDING_CONTACT_ROUTE,
  patchRuntimeConfig,
  routePayload,
  holdRoutePayload,
} from "./helpers";

const evidenceGroup = "landing-contact-interaction-states";
type ContactResponse = (route: Route) => Promise<void>;

async function setContactInputs(form: Locator) {
  await form.locator('input[name="full_name"]').fill("Landing Reviewer");
  await form.locator('input[name="email"]').fill("lhwmilsokgrmgptsihhuoljt@example.invalid");
  await form.locator('input[name="organization_name"]').fill("MasarX");
  await form.locator('input[name="role"]').fill("Ops");
  await form.locator('textarea[name="notes"]').fill("Test lead.");
}

test.describe("landing contact interaction capture", () => {
  test("captures validating, submitting, success, error, and dedupe states", async ({ page }) => {
    await patchRuntimeConfig(page, {
      contactEndpoint: LANDING_CONTACT_ENDPOINT_MOCK,
      turnstileSiteKey: "",
    });

    let activeContactResponse: ContactResponse = routePayload({ ok: true });

    await page.route(LANDING_CONTACT_ROUTE, async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }

      await activeContactResponse(route);
    });

    const formLocator = page.locator("[data-contact-form]");
    const submitButton = formLocator.locator('button[type="submit"]');
    const statusLocator = page.locator("[data-contact-status]");

    const goTo = async () => {
      await page.goto("/?motion=off");
    };

    // Validating/mapped client error state.
    activeContactResponse = routePayload({ ok: false, error: { code: "invalid_email" } }, 400);
    await goTo();
    await setContactInputs(formLocator);
    await submitButton.click();
    await expect(statusLocator).toContainText("Please enter a valid email.");
    await captureFullPageIfEnabled(page, resolveEvidencePath, evidenceGroup, "landing-contact-validation.png");

    // Submitting/in-flight state.
    const submission = holdRoutePayload({ ok: true });
    let submissionCalls = 0;
    activeContactResponse = async (route) => {
      submissionCalls += 1;
      await submission.respond(route);
    };
    await goTo();
    await setContactInputs(formLocator);

    const submitResponse = page.waitForResponse((response) =>
      response.url().includes(LANDING_CONTACT_ENDPOINT_MOCK)
    );
    await submitButton.click();
    await expect.poll(() => submissionCalls).toBe(1);
    await expect(statusLocator).toContainText("Sending...");
    await captureFullPageIfEnabled(page, resolveEvidencePath, evidenceGroup, "landing-contact-submitting.png");
    submission.release();
    await submitResponse;
    await expect(statusLocator).toHaveText("Your request is under review.");
    expect(submissionCalls).toBe(1);

    // Success state.
    activeContactResponse = routePayload({ ok: true }, 200);
    await goTo();
    await setContactInputs(formLocator);
    await submitButton.click();
    await expect(statusLocator).toHaveText("Your request is under review.");
    await captureFullPageIfEnabled(page, resolveEvidencePath, evidenceGroup, "landing-contact-success.png");

    // Generic error state.
    activeContactResponse = routePayload({ ok: false }, 500);
    await goTo();
    await setContactInputs(formLocator);
    await submitButton.click();
    await expect(statusLocator).toContainText("Something went wrong");
    await captureFullPageIfEnabled(page, resolveEvidencePath, evidenceGroup, "landing-contact-error.png");

    // Repeat submission still renders the same neutral confirmation message.
    activeContactResponse = routePayload({ ok: true, id: "22222222-2222-4222-8222-222222222222" }, 200);
    await goTo();
    await setContactInputs(formLocator);
    await submitButton.click();
    await expect(statusLocator).toHaveText(
      "Your request is under review. Reference: 22222222-2222-4222-8222-222222222222",
    );
    await captureFullPageIfEnabled(page, resolveEvidencePath, evidenceGroup, "landing-contact-deduped.png");
  });
});
