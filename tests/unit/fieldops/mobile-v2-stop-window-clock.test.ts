import { formatMobileV2ClockTimes } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";

test("stop window times follow the driver's language", () => {
  expect(formatMobileV2ClockTimes("09:00–11:30", "en-SA")).toMatch(/^9:00\sAM–11:30\sAM$/);
  expect(formatMobileV2ClockTimes("09:00", "ar-SA")).toContain("٩:٠٠");
  expect(formatMobileV2ClockTimes("Anytime", "ar-SA")).toBe("Anytime");
});
