/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react";

jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));

import { getStrings } from "../../../apps/fieldops/src/i18n";
import {
  resolveMobileV2LookupStopId,
  resolveMobileV2ScanActionKey,
  resolveMobileV2ScanTitle,
  useMobileV2ScanOriginTab,
} from "../../../apps/fieldops/src/mobile-v2-scan-entry";

describe("opening the parcel scanner", () => {
  test("Back returns to the screen the scanner was opened from", () => {
    const view = renderHook(({ tab }) => useMobileV2ScanOriginTab(tab), { initialProps: { tab: "mobile-route" } });
    view.rerender({ tab: "mobile-scan" });
    expect(view.result.current).toBe("mobile-route");
    view.rerender({ tab: "mobile-lookup" });
    view.rerender({ tab: "mobile-loader-scan" });
    view.rerender({ tab: "mobile-loader-scan" });
    expect(view.result.current).toBe("mobile-lookup");
  });

  test("a driver scans parcels to load; a loader keeps the hub title and the tenant's default", () => {
    const strings = getStrings("en");
    expect(resolveMobileV2ScanTitle("driver", strings)).toBe("Scan parcels");
    expect(resolveMobileV2ScanTitle("loader", strings)).toBe("Loader · Scan");
    expect(resolveMobileV2ScanActionKey(null, "driver", { defaultAction: "sort" })).toBe("load");
    expect(resolveMobileV2ScanActionKey(null, "loader", { defaultAction: "receive" })).toBe("receive");
    expect(resolveMobileV2ScanActionKey("unload", "driver", { defaultAction: "sort" })).toBe("unload");
  });

  test("a lookup result opens only a stop on the driver's own route", () => {
    const tasks = [
      { task_id: "pickup:1", code: "TEST-1" },
      { task_id: "stop:abc", code: "TEST-1" },
    ];
    expect(resolveMobileV2LookupStopId(" test-1 ", tasks)).toBe("abc");
    expect(resolveMobileV2LookupStopId("TEST-2", tasks)).toBeNull();
    expect(resolveMobileV2LookupStopId("", tasks)).toBeNull();
  });
});
