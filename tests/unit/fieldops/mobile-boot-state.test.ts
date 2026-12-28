import {
  FIELDOPS_BOOT_STATE_KEYS,
  type FieldOpsAuthOfflineReadiness,
  isFieldOpsAuthOfflineReady,
  loadFieldOpsBootState,
} from "../../../apps/fieldops/src/mobile-boot-state";
import { createFieldOpsTimeFormatter, formatFieldOpsDay } from "../../../apps/fieldops/src/i18n";

describe("FieldOps boot state", () => {
  test("loads all local preferences in parallel and preserves their values", async () => {
    const pending = new Map<string, { resolve: (value: unknown) => void }>();
    const get = jest.fn((key: string) => new Promise<unknown>((resolve) => {
      pending.set(key, { resolve });
    }));
    const store = {
      init: jest.fn(async () => undefined),
      get,
      set: jest.fn(async () => undefined),
      remove: jest.fn(async () => undefined),
      clear: jest.fn(async () => 0),
    };

    const resultPromise = loadFieldOpsBootState(store);
    await Promise.resolve();

    expect(get).toHaveBeenCalledTimes(FIELDOPS_BOOT_STATE_KEYS.length);
    expect(get.mock.calls.map(([key]) => key)).toEqual(FIELDOPS_BOOT_STATE_KEYS);

    for (const [key, entry] of pending) entry.resolve(`value:${key}`);
    await expect(resultPromise).resolves.toEqual(
      Object.fromEntries(FIELDOPS_BOOT_STATE_KEYS.map((key) => [key, `value:${key}`])),
    );
  });

  test("allows a missing preference without weakening boot readiness", async () => {
    const store = {
      init: jest.fn(async () => undefined),
      get: jest.fn(async (key: string) => key === "locale_mode_v1" ? "ar-SA" : null),
      set: jest.fn(async () => undefined),
      remove: jest.fn(async () => undefined),
      clear: jest.fn(async () => 0),
    };

    const state = await loadFieldOpsBootState(store);

    expect(state.locale_mode_v1).toBe("ar-SA");
    expect(state.direction_mode_v1).toBeNull();
    expect(store.get).toHaveBeenCalledTimes(FIELDOPS_BOOT_STATE_KEYS.length);
  });

  test("treats one unavailable preference as a default while loading the rest", async () => {
    const store = {
      init: jest.fn(async () => undefined),
      get: jest.fn(async (key: string) => {
        if (key === "direction_mode_v1") throw new Error("offline storage read failed");
        return key === "locale_mode_v1" ? "en-US" : null;
      }),
      set: jest.fn(async () => undefined),
      remove: jest.fn(async () => undefined),
      clear: jest.fn(async () => 0),
    };

    await expect(loadFieldOpsBootState(store)).resolves.toMatchObject({
      locale_mode_v1: "en-US",
      direction_mode_v1: null,
    });
  });

  const readinessCases: Array<[FieldOpsAuthOfflineReadiness, boolean]> = [
    [{ authReady: false, hasSession: true, offlineScopeBound: true }, false],
    [{ authReady: true, hasSession: false, offlineScopeBound: true }, false],
    [{ authReady: true, hasSession: true, offlineScopeBound: false }, false],
    [{ authReady: true, hasSession: true, offlineScopeBound: true }, true],
  ];
  test.each(readinessCases)("requires auth and offline scope readiness before shell actions (%#)", (input, expected) => {
    expect(isFieldOpsAuthOfflineReady(input)).toBe(expected);
  });

  test("reuses bounded locale and time-zone formatters", () => {
    const first = createFieldOpsTimeFormatter("en-US", "Asia/Riyadh");
    const second = createFieldOpsTimeFormatter("en-US", "Asia/Riyadh");

    expect(second).toBe(first);
    expect(second.format(new Date("2026-01-01T12:00:00Z"))).toBe(
      first.format(new Date("2026-01-01T12:00:00Z")),
    );
    expect(formatFieldOpsDay(new Date("2026-01-01T12:00:00Z"), "en-US", "Asia/Riyadh")).toContain("Thursday");
  });
});
