import { test } from "@playwright/test";
import { exerciseShipmentChange } from "./utils/shipment-amend-cancel";

test("Portal amends a shipment and verifies the saved change", async ({ page }, testInfo) => {
  await exerciseShipmentChange(page, testInfo, "portal", "modify");
});

test("Portal soft-cancels an eligible shipment and blocks expired cancellation", { tag: "@portal-cancel" }, async ({ page }, testInfo) => {
  await exerciseShipmentChange(page, testInfo, "portal", "cancel");
});
