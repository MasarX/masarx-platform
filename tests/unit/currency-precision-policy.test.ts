import { formatMoneyLabel } from "../../apps/fieldops/src/mobile-shell-surface-helpers";

test.each([
  ["JPY", "JPY\u00a012"],
  ["USD", "USD\u00a012.35"],
  ["KWD", "KWD\u00a012.346"],
  [null, "SAR\u00a012.35"],
] as const)("uses the display precision for %s", (currency, expected) => {
  expect(formatMoneyLabel(12.3456, currency, "en")).toBe(expected);
});

test("continues to omit missing or non-finite amounts", () => {
  expect(formatMoneyLabel(null, "KWD", "en")).toBeNull();
  expect(formatMoneyLabel(Infinity, "KWD", "en")).toBeNull();
});
