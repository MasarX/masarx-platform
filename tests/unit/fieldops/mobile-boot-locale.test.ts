import { loadFieldOpsBootLocale } from "../../../apps/fieldops/src/mobile-boot-locale";
import { MOBILE_V2_KV_KEYS } from "../../../apps/fieldops/src/mobile-v2-display-prefs";

function storage(saved: string | null) {
  return { getItem: jest.fn(async () => saved), setItem: jest.fn(async () => undefined), removeItem: jest.fn(async () => undefined) };
}

test("the saved language wins over the build's", async () => {
  await expect(loadFieldOpsBootLocale(storage("en-SA"), "ar")).resolves.toBe("en-SA");
  await expect(loadFieldOpsBootLocale(storage("ar-SA"), "en")).resolves.toBe("ar-SA");
});

test("an Arabic build with no saved language opens the shell in Arabic too", async () => {
  const store = storage(null);
  await expect(loadFieldOpsBootLocale(store, "ar")).resolves.toBe("ar-SA");
  expect(store.setItem).toHaveBeenCalledWith(MOBILE_V2_KV_KEYS.locale, "ar-SA");
});

test("an English build saves nothing, and a broken store still starts", async () => {
  const store = storage(null);
  await expect(loadFieldOpsBootLocale(store, "en")).resolves.toBe("en-SA");
  expect(store.setItem).not.toHaveBeenCalled();
  const broken = { ...storage(null), getItem: jest.fn(async () => { throw new Error("no storage"); }) };
  await expect(loadFieldOpsBootLocale(broken, "en")).resolves.toBe("en-SA");
});
