import { spawnSync } from "node:child_process";
import { expect, type Page } from "@playwright/test";
import { loadE2EEnv } from "./env";
import { assertE2EMutationsAllowed } from "./mutations";

type FixtureSummary = {
  support_cases: {
    timing_change: {
      id: string;
      change_summary: string;
    };
    applied_location_change: {
      id: string;
      change_summary: string;
    };
    pending_review_primary: {
      id: string;
      change_summary: string;
    };
    pending_review_secondary: {
      id: string;
      change_summary: string;
    };
  };
};

export function provisionCustomerShipmentChangeReviewFixtures(): FixtureSummary {
  loadE2EEnv();
  assertE2EMutationsAllowed({
    label: "customer-shipment-change-review",
    details: "This test provisions synthetic shipment change cases.",
  });
  const result = spawnSync(
    process.execPath,
    ["scripts/qa/provision-customer-shipment-change-review-fixtures.js"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
    },
  );

  if (result.status !== 0) {
    throw new Error(
      result.stderr?.trim() ||
        result.stdout?.trim() ||
        "failed to provision customer shipment change review fixtures",
    );
  }

  return JSON.parse(result.stdout.trim()) as FixtureSummary;
}

export async function approveShipmentChange(page: Page, app: "console" | "portal", caseId: string) {
  const approve = page.getByTestId(`${app}-customer-shipment-changes-review-approve`);
  // The Portal asks once more before it applies the change.
  if (app === "portal") await approve.click();
  const [response] = await Promise.all([
    page.waitForResponse((result) =>
      result.request().method() === "POST" &&
      new URL(result.url()).pathname.endsWith("/rpc/public_tracking_review_request_v1"),
    ),
    (app === "portal" ? page.getByTestId("portal-customer-shipment-changes-review-confirm-submit") : approve).click(),
  ]);
  // Report the decision without logging the shipment snapshot.
  expect(response.status()).toBe(200);
  const result = await response.json();
  expect({
    ok: result.ok,
    outcome: result.outcome,
    caseMatches: result.support_case_id === caseId,
    errorCode: result.error?.code,
  }).toEqual({ ok: true, outcome: "applied", caseMatches: true, errorCode: undefined });
}
