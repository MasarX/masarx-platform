import { formatRelativeAge } from "../../../apps/fieldops/src/mobile-outbox-aging";

const NOW = Date.parse("2026-04-21T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("formatRelativeAge", () => {
  // Pins "now" for the 7-day date fallback (#1453; QA ruling, condition 3).
  beforeEach(() => jest.useFakeTimers({ now: NOW }));
  afterEach(() => jest.useRealTimers());

  test("zero and negative intervals are 'now'", () => {
    expect(formatRelativeAge(0, "en", "Asia/Riyadh")).toBe("now");
    expect(formatRelativeAge(-5_000, "en", "Asia/Riyadh")).toBe("now");
    expect(formatRelativeAge(30 * 1_000, "en", "Asia/Riyadh")).toBe("now");
  });

  test("minutes band", () => {
    expect(formatRelativeAge(1 * MINUTE, "en", "Asia/Riyadh")).toBe("1m ago");
    expect(formatRelativeAge(3 * MINUTE, "en", "Asia/Riyadh")).toBe("3m ago");
    expect(formatRelativeAge(59 * MINUTE, "en", "Asia/Riyadh")).toBe("59m ago");
  });

  test("hours band", () => {
    expect(formatRelativeAge(1 * HOUR, "en", "Asia/Riyadh")).toBe("1h ago");
    expect(formatRelativeAge(2 * HOUR, "en", "Asia/Riyadh")).toBe("2h ago");
    expect(formatRelativeAge(12 * HOUR, "en", "Asia/Riyadh")).toBe("12h ago");
    expect(formatRelativeAge(23 * HOUR + 59 * MINUTE, "en", "Asia/Riyadh")).toBe("23h ago");
  });

  test("days band rounds down", () => {
    expect(formatRelativeAge(DAY - 1, "en", "Asia/Riyadh")).toBe("23h ago");
    expect(formatRelativeAge(1 * DAY, "en", "Asia/Riyadh")).toBe("yesterday");
    expect(formatRelativeAge(DAY - 1, "ar", "Asia/Riyadh")).toBe("قبل ٢٣ ساعة");
    expect(formatRelativeAge(1 * DAY, "ar", "Asia/Riyadh")).toBe("أمس");
    expect(formatRelativeAge(2 * DAY + 3 * HOUR, "en", "Asia/Riyadh")).toBe("2d ago");
    expect(formatRelativeAge(10 * DAY, "en", "UTC", NOW)).toBe("Apr 11, 2026");
  });

  test("non-finite input is 'now'", () => {
    expect(formatRelativeAge(Number.NaN, "en", "Asia/Riyadh")).toBe("now");
    expect(formatRelativeAge(Number.POSITIVE_INFINITY, "en", "Asia/Riyadh")).toBe("now");
  });
});
