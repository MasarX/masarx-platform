import {
  getCachedDateTimeFormatter,
  getCachedNumberFormatter,
} from "../../packages/ui/src/intl-cache";

describe("shared Intl formatter cache", () => {
  test("reuses number formatters when equivalent options are recreated", () => {
    const constructor = jest.spyOn(Intl, "NumberFormat");
    const first = getCachedNumberFormatter("en-US", {
      maximumFractionDigits: 3,
      minimumIntegerDigits: 7,
    });
    const second = getCachedNumberFormatter("en-US", {
      minimumIntegerDigits: 7,
      maximumFractionDigits: 3,
    });

    expect(second).toBe(first);
    expect(constructor).toHaveBeenCalledTimes(1);
    constructor.mockRestore();
  });

  test("reuses date formatters for repeated date-cell options", () => {
    const constructor = jest.spyOn(Intl, "DateTimeFormat");
    const first = getCachedDateTimeFormatter("en-CA", {
      timeZone: "Pacific/Apia",
      dateStyle: "short",
    });
    const second = getCachedDateTimeFormatter("en-CA", {
      dateStyle: "short",
      timeZone: "Pacific/Apia",
    });

    expect(second).toBe(first);
    expect(constructor).toHaveBeenCalledTimes(1);
    constructor.mockRestore();
  });
});
