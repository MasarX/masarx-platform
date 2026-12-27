/** @jest-environment jsdom */
// Start-of-day helpers: policy documents, policy text by language, and the ticks
// that belong to one shift.
import { act, renderHook } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import {
  buildMobileV2KycDocs,
  localizeMobileV2PolicyItems,
  useMobileV2PreShiftChecks,
} from "../../../apps/fieldops/src/mobile-v2-start-of-day";

// The app code must share the renderer's React instance.
jest.mock(
  require.resolve("react", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")],
  }),
  () => jest.requireActual("react"),
);

const items = [
  { id: "fuel", label: "Fuel", labelAr: "الوقود", sub: "Or refuel", subAr: "أو عبّئ" },
  { id: "tires", label: "Tires", labelAr: "الإطارات", sub: "Walk around" },
  { id: "custom", label: "Custom", sub: "Tenant text" },
];

test("policy text follows the language and never mixes Arabic labels with English help", () => {
  expect(localizeMobileV2PolicyItems(items, "en-SA").map((i) => [i.label, i.sub])).toEqual([
    ["Fuel", "Or refuel"], ["Tires", "Walk around"], ["Custom", "Tenant text"],
  ]);
  expect(localizeMobileV2PolicyItems(items, "ar-SA").map((i) => [i.label, i.sub])).toEqual([
    ["الوقود", "أو عبّئ"], ["الإطارات", ""], ["Custom", "Tenant text"],
  ]);
});

test("the documents asked for are the ones the policy requires", () => {
  const keys = (required: string[]) => buildMobileV2KycDocs([], required, EN_STRINGS).map((doc) => doc.key);
  expect(keys([])).toEqual(["idDoc", "licenseDoc"]);
  expect(keys(["national_id", "driving_licence", "vehicle_photos"])).toEqual(["idDoc", "licenseDoc"]);
  expect(keys(["national_id", "iqama"])).toEqual(["iqamaDoc"]);
  expect(keys(["driving_licence"])).toEqual(["licenseDoc"]);
  expect(buildMobileV2KycDocs([], ["iqama"], AR_STRINGS)[0]!.title).toBe(AR_STRINGS.kycDocsScreen.iqamaTitle);
});

test("a national ID photo does not satisfy a policy that asks for the Iqama", () => {
  const uploaded = [{ docKey: "idDoc", state: "uploaded" }];
  expect(buildMobileV2KycDocs(uploaded, ["iqama"], EN_STRINGS)[0]!.status).toBe("pending");
  expect(buildMobileV2KycDocs(uploaded, ["national_id"], EN_STRINGS)[0]!.status).toBe("uploaded");
  expect(buildMobileV2KycDocs([{ docKey: "iqamaDoc", state: "rejected" }], ["iqama"], EN_STRINGS)[0]!.status)
    .toBe("rejected");
});

test("a refused photo shows why, in the app language", () => {
  const refused = [{ docKey: "idDoc", state: "rejected", reviewReason: "The photo is blurred" }];
  expect(buildMobileV2KycDocs(refused, ["national_id"], EN_STRINGS)[0]!.hint).toBe("Reason: The photo is blurred");
  expect(buildMobileV2KycDocs(refused, ["national_id"], AR_STRINGS)[0]!.hint).toBe("السبب: The photo is blurred");
  expect(buildMobileV2KycDocs([{ ...refused[0]!, state: "approved" }], ["national_id"], EN_STRINGS)[0]!.hint).toBeUndefined();
});

test("ticks start empty, clear with the shift, and are not needed once the shift is cleared", () => {
  const base = { policyItems: items, shiftId: "shift-1" as string | null, shiftCleared: false, locale: "en-SA" };
  const { result, rerender } = renderHook((input: typeof base) => useMobileV2PreShiftChecks(input), {
    initialProps: base,
  });
  expect(result.current).toMatchObject({ checkedIds: [], done: false });
  for (const id of ["custom", "fuel", "tires"]) act(() => result.current.toggle(id));
  expect(result.current).toMatchObject({ checkedIds: ["fuel", "tires", "custom"], done: true });
  act(() => result.current.toggle("fuel"));
  expect(result.current.done).toBe(false);

  rerender({ ...base, shiftId: "shift-2" });
  expect(result.current).toMatchObject({ checkedIds: [], done: false });
  rerender({ ...base, shiftId: "shift-2", shiftCleared: true });
  expect(result.current.done).toBe(true);
});

test("an unknown policy is not done, and a policy without checks is", () => {
  const read = (policyItems: typeof items | undefined) =>
    renderHook(() => useMobileV2PreShiftChecks({ policyItems, shiftId: "s", shiftCleared: false, locale: "en" }))
      .result.current.done;
  expect(read(undefined)).toBe(false);
  expect(read([])).toBe(true);
});
