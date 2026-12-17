// #2246: the FieldOps connectivity summary, its reason labels and the route stop chips come from
// the EN and AR catalogs. Counts take their CLDR plural form (#2198), numbers take the display
// locale's digits, and each value is a first-strong isolate in Arabic. Every expected text is typed.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { formatConnectivitySummary } from "../../../apps/fieldops/src/mobile-shell-connectivity";
import {
  formatRouteStopDetailChips,
  formatRouteStopEta,
} from "../../../apps/fieldops/src/mobile-shell-surface-helpers";

const FSI = "⁨";
const PDI = "⁩";
const COUNTS = [0, 1, 2, 3, 11, 100] as const;

function summary(
  locale: string,
  status: "online" | "degraded" | "offline",
  outboxCount = 0,
  reasons: string[] = [],
): string {
  return formatConnectivitySummary({
    status,
    reasons,
    outboxCount,
    lastSyncSuccessAt: null,
    locale,
    timeZone: "Asia/Riyadh",
  });
}

const NO_LABELS = { status: null, kind: null } as const;

function chips(
  locale: string,
  stop: Partial<Parameters<typeof formatRouteStopDetailChips>[0]>,
): string[] {
  return formatRouteStopDetailChips(
    {
      sequence: null,
      etaMin: null,
      packageCount: null,
      codAmount: null,
      currency: null,
      ...stop,
    },
    NO_LABELS,
    locale,
  );
}

describe("connectivity summary", () => {
  test("queued retries take the Arabic plural form and Arabic-Indic digits", () => {
    expect(COUNTS.map((count) => summary("ar-SA", "offline", count))).toEqual([
      "ستُحفظ الإجراءات في قائمة الانتظار حتى يعود الاتصال",
      "إجراء واحد بانتظار إعادة المحاولة",
      "إجراءان بانتظار إعادة المحاولة",
      `${FSI}٣${PDI} إجراءات بانتظار إعادة المحاولة`,
      `${FSI}١١${PDI} إجراءً بانتظار إعادة المحاولة`,
      `${FSI}١٠٠${PDI} إجراء بانتظار إعادة المحاولة`,
    ]);
  });

  test("queued retries read in English with Latin digits", () => {
    expect([1, 2].map((count) => summary("en", "offline", count))).toEqual([
      "1 action queued for retry",
      "2 actions queued for retry",
    ]);
    expect(summary("en", "offline", 0)).toBe(
      "Actions will queue until connectivity returns",
    );
  });

  test("states and reasons come from the catalog in each language", () => {
    expect(summary("ar-SA", "online")).toBe("الاتصال سليم");
    expect(summary("en", "online")).toBe("Healthy connection");
    expect(
      summary("ar-SA", "degraded", 0, ["sync_errors", "queue_pressure"]),
    ).toBe("أخطاء مزامنة حديثة وضغط على قائمة الانتظار");
    expect(
      summary("en", "degraded", 0, ["sync_errors", "queue_pressure"]),
    ).toBe("Recent sync errors, Queue pressure");
    expect(
      ["network_unavailable", "stale_sync", "missing_sync_baseline"].map(
        (reason) => summary("ar-SA", "degraded", 0, [reason]),
      ),
    ).toEqual(["الشبكة غير متاحة", "المزامنة قديمة", "لا توجد مزامنة سابقة"]);
    // A reason without a label is not shown as a raw key.
    expect(summary("ar-SA", "degraded", 0, ["unknown_reason"])).toBe(
      "الاتصال ضعيف",
    );
    expect(summary("en", "degraded", 0, ["unknown_reason"])).toBe(
      "Connection is degraded",
    );
  });
});

describe("route stop detail chips", () => {
  test("parcel counts take the Arabic plural form and Arabic-Indic digits", () => {
    expect(
      COUNTS.map((count) => chips("ar-SA", { packageCount: count })[0]),
    ).toEqual([
      `${FSI}٠${PDI} طرود`,
      "طرد واحد",
      "طردان",
      `${FSI}٣${PDI} طرود`,
      `${FSI}١١${PDI} طردًا`,
      `${FSI}١٠٠${PDI} طرد`,
    ]);
    expect(
      [1, 2].map((count) => chips("en", { packageCount: count })[0]),
    ).toEqual(["1 parcel", "2 parcels"]);
  });

  test("ETA minutes take the Arabic plural form and Arabic-Indic digits", () => {
    expect(COUNTS.map((count) => chips("ar-SA", { etaMin: count })[0])).toEqual(
      [
        `الوصول المتوقع · ${FSI}٠${PDI} دقيقة`,
        "الوصول المتوقع · دقيقة واحدة",
        "الوصول المتوقع · دقيقتان",
        `الوصول المتوقع · ${FSI}٣${PDI} دقائق`,
        `الوصول المتوقع · ${FSI}١١${PDI} دقيقة`,
        `الوصول المتوقع · ${FSI}١٠٠${PDI} دقيقة`,
      ],
    );
    expect([1, 2].map((count) => chips("en", { etaMin: count })[0])).toEqual([
      "ETA · 1 min",
      "ETA · 2 min",
    ]);
    // The route list shares the one ETA text; minutes are rounded.
    expect(formatRouteStopEta(2.4, "ar")).toBe("الوصول المتوقع · دقيقتان");
    expect(formatRouteStopEta(10.6, "en")).toBe("ETA · 11 min");
  });

  test("stop number and COD amount follow the display locale", () => {
    expect(
      chips("ar-SA", { sequence: 12, codAmount: 1234.5, currency: "SAR" }),
    ).toEqual([
      `المحطة ${FSI}١٢${PDI}`,
      `${FSI}‏١٢٣٤٫٥٠ SAR${PDI} دفع عند الاستلام`,
    ]);
    expect(
      chips("en", { sequence: 12, codAmount: 1234.5, currency: "SAR" }),
    ).toEqual(["Stop 12", "SAR 1234.50 COD"]);
    // The amount keeps its currency's minor units.
    expect(chips("en", { codAmount: 12.3456, currency: "KWD" })).toEqual([
      "KWD 12.346 COD",
    ]);
  });

  test("chips keep their order around the caller's status and kind labels", () => {
    expect(
      formatRouteStopDetailChips(
        {
          sequence: 3,
          etaMin: 3,
          packageCount: 3,
          codAmount: 10,
          currency: "SAR",
        },
        { status: "status-label", kind: "kind-label" },
        "en",
      ),
    ).toEqual([
      "status-label",
      "Stop 3",
      "kind-label",
      "ETA · 3 min",
      "3 parcels",
      "SAR 10.00 COD",
    ]);
  });
});

describe("App.tsx", () => {
  const app = readFileSync(
    resolve(__dirname, "../../../apps/fieldops/App.tsx"),
    "utf8",
  );

  test("renders the shared catalog texts instead of English literals", () => {
    expect(app).toContain("formatConnectivitySummary({");
    expect(app).toContain("const statusChips = formatRouteStopDetailChips(");
    expect(app.match(/meta\.push\(formatRouteStopEta\(/g)).toHaveLength(2);
    expect(app).toContain("{strings.shell.network_label}: ");
    expect(app).toContain(
      "{strings.shell.pending_actions}: {formatMobileV2Number(outboxCount, selectedLocaleMode)}",
    );
    for (const literal of [
      "Healthy connection",
      "queued for retry",
      "Actions will queue until connectivity returns",
      "Connection is degraded",
      "Network unavailable",
      "Recent sync errors",
      "Queue pressure",
      "Sync is stale",
      "Sync baseline missing",
      "m ETA`",
      "Stop #",
      " packages",
      "} COD`",
      "Network: {",
      "Pending actions: {",
    ]) {
      expect(app).not.toContain(literal);
    }
  });
});
