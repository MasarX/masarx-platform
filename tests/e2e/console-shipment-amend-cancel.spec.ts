import { test } from "@playwright/test";
import { exerciseShipmentChange } from "./utils/shipment-amend-cancel";

test("Console amends a shipment and verifies the saved change", async ({ page }, testInfo) => {
  await exerciseShipmentChange(page, testInfo, "console", "modify");
});

test("Console soft-cancels an eligible shipment and blocks expired cancellation", async ({ page }, testInfo) => {
  await exerciseShipmentChange(page, testInfo, "console", "cancel");
});
