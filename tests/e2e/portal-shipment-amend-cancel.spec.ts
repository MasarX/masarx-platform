import { test } from "@playwright/test";
import { exerciseSenderCancelRequest } from "./utils/portal-sender-cancel-request";
import { exerciseShipmentChange } from "./utils/shipment-amend-cancel";

test("Portal amends a shipment and verifies the saved change", async ({ page }, testInfo) => {
  await exerciseShipmentChange(page, testInfo, "portal", "modify");
});

test("Portal soft-cancels an eligible shipment and blocks expired cancellation", { tag: "@portal-cancel" }, async ({ page }, testInfo) => {
  await exerciseShipmentChange(page, testInfo, "portal", "cancel");
});

test("Portal sender asks to cancel a shipment and sees the staff decision in English and Arabic", async ({ page }, testInfo) => {
  await exerciseSenderCancelRequest(page, testInfo);
});
