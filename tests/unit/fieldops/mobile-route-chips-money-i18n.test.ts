// #2257: FieldOps route stop status and kind chips, parcel counts, stop numbers and every COD
// amount come from the EN and AR catalogs. Money goes through the one `formatMoneyLabel`, with the
// display locale's digits (bare `ar` gives Arabic-Indic). Every expected text is typed.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  extractRouteCardSnapshot,
  extractTaskCardSnapshot,
  formatCodAmountLabel,
  formatMoneyLabel,
  formatOperationalStatusChip,
  formatRouteStopDetailChips,
  formatRouteStopKind,
  formatRouteStopNumber,
} from "../../../apps/fieldops/src/mobile-shell-surface-helpers";
import { formatMobileV2ParcelCount } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";

const FSI = "⁨";
const PDI = "⁩";
const RLM = "‏";
const NBSP = " ";
const COUNTS = [0, 1, 2, 3, 11, 100] as const;
// Bare `ar` and `ar-SA` both map to Arabic-Indic digits in the numeral policy.
const ARABIC_INDIC_LOCALES = ["ar", "ar-SA"] as const;

describe("money labels", () => {
  test.each(ARABIC_INDIC_LOCALES)(
    "%s amounts use Arabic-Indic digits and the currency's minor units",
    (locale) => {
      expect(formatMoneyLabel(12.5, "SAR", locale)).toBe(
        `${RLM}١٢٫٥٠${NBSP}SAR`,
      );
      expect(formatMoneyLabel(12.3456, "KWD", locale)).toBe(
        `${RLM}١٢٫٣٤٦${NBSP}KWD`,
      );
      expect(formatMoneyLabel(12.3456, "JPY", locale)).toBe(
        `${RLM}١٢${NBSP}JPY`,
      );
      // A stop without a currency reads in SAR.
      expect(formatMoneyLabel(12.5, null, locale)).toBe(
        `${RLM}١٢٫٥٠${NBSP}SAR`,
      );
    },
  );

  test("the region policy applies to money", () => {
    // The region policy applies: ar-AE keeps Latin digits.
    expect(formatMoneyLabel(12.5, "SAR", "ar-AE")).toBe(
      `${RLM}12.50${NBSP}SAR`,
    );
  });

  test("English amounts keep Latin digits and no grouping", () => {
    expect(formatMoneyLabel(1234567.5, "SAR", "en")).toBe(
      `SAR${NBSP}1234567.50`,
    );
    expect(formatMoneyLabel(null, "SAR", "en")).toBeNull();
    expect(formatMoneyLabel(Number.NaN, "SAR", "ar")).toBeNull();
  });

  test("the COD suffix comes from the catalog", () => {
    for (const locale of ARABIC_INDIC_LOCALES) {
      expect(formatCodAmountLabel(12.5, "SAR", locale)).toBe(
        `${FSI}${RLM}١٢٫٥٠${NBSP}SAR${PDI} دفع عند الاستلام`,
      );
    }
    expect(formatCodAmountLabel(12.5, "SAR", "en")).toBe(`SAR${NBSP}12.50 COD`);
    expect(formatCodAmountLabel(null, "SAR", "ar")).toBeNull();
  });

  test("route and task cards carry the amount, not English display text", () => {
    const detail = { cod_amount: "12.5", currency: "SAR" };
    for (const card of [
      extractRouteCardSnapshot(detail),
      extractTaskCardSnapshot(detail),
    ]) {
      expect(card).toMatchObject({ codAmount: 12.5, currency: "SAR" });
      expect(card).not.toHaveProperty("codBadge");
    }
    expect(
      extractRouteCardSnapshot({ cod_amount: "Infinity", currency: "SAR" })
        .codAmount,
    ).toBeNull();
  });

  test("the stop detail COD chip uses the same money label", () => {
    const stop = {
      sequence: null,
      etaMin: null,
      packageCount: null,
      codAmount: 12.5,
      currency: "SAR",
    };
    const labels = { status: null, kind: null };
    for (const locale of ["ar", "ar-SA", "en"]) {
      expect(formatRouteStopDetailChips(stop, labels, locale)).toEqual([
        formatCodAmountLabel(12.5, "SAR", locale),
      ]);
    }
  });
});

describe("parcel counts and stop numbers", () => {
  test.each(ARABIC_INDIC_LOCALES)(
    "%s parcel counts take their plural form and Arabic-Indic digits",
    (locale) => {
      expect(
        COUNTS.map((count) => formatMobileV2ParcelCount(count, locale)),
      ).toEqual([
        `${FSI}٠${PDI} طرود`,
        "طرد واحد",
        "طردان",
        `${FSI}٣${PDI} طرود`,
        `${FSI}١١${PDI} طردًا`,
        `${FSI}١٠٠${PDI} طرد`,
      ]);
    },
  );

  test("English parcel counts take their plural form", () => {
    expect(
      COUNTS.map((count) => formatMobileV2ParcelCount(count, "en")),
    ).toEqual([
      "0 parcels",
      "1 parcel",
      "2 parcels",
      "3 parcels",
      "11 parcels",
      "100 parcels",
    ]);
  });

  test("stop numbers come from the catalog", () => {
    expect(formatRouteStopNumber(12, "ar")).toBe(`المحطة ${FSI}١٢${PDI}`);
    expect(formatRouteStopNumber(12, "ar-SA")).toBe(`المحطة ${FSI}١٢${PDI}`);
    expect(formatRouteStopNumber(12, "en")).toBe("Stop 12");
  });
});

describe("status and kind chips", () => {
  test.each([
    ["open", null, "Open", "مفتوحة"],
    ["in_progress", "en_route", "On the way", "في الطريق"],
    ["in_progress", "unlisted_reason", "In progress", "قيد التنفيذ"],
    ["completed", null, "Completed", "مكتملة"],
    [" HELD ", null, "On hold", "معلّق"],
    [null, "arrived", "Arrived", "تم الوصول"],
    ["unlisted_status", null, "Other status", "حالة أخرى"],
  ] as const)(
    "status %p reason %p reads %p and %p",
    (status, reason, english, arabic) => {
      expect(formatOperationalStatusChip(status, reason, "en")).toBe(english);
      expect(formatOperationalStatusChip(status, reason, "ar")).toBe(arabic);
      expect(formatOperationalStatusChip(status, reason, "ar-SA")).toBe(arabic);
    },
  );

  test("a stop without a status or reason has no chip", () => {
    expect(formatOperationalStatusChip(null, null, "ar")).toBeNull();
    expect(formatOperationalStatusChip("  ", undefined, "en")).toBeNull();
  });

  test.each([
    ["delivery", "Delivery", "تسليم"],
    ["pickup", "Pickup", "استلام"],
    ["rto", "Return to origin", "إرجاع إلى المرسل"],
    ["route_stop_execute", "Stop", "محطة"],
  ] as const)("kind %p reads %p and %p", (kind, english, arabic) => {
    expect(formatRouteStopKind(kind, "en")).toBe(english);
    expect(formatRouteStopKind(kind, "ar")).toBe(arabic);
    expect(formatRouteStopKind(kind, "ar-SA")).toBe(arabic);
  });

  test("a stop without a kind has no kind chip", () => {
    expect(formatRouteStopKind(null, "ar")).toBeNull();
  });
});

describe("App.tsx", () => {
  const app = readFileSync(
    resolve(__dirname, "../../../apps/fieldops/App.tsx"),
    "utf8",
  );

  test("renders the shared formatters instead of English literals and raw codes", () => {
    for (const literal of [
      " pkg",
      "codBadge",
      "`#${",
      "function formatOperationalStatusChip(",
      "{entry.route.status}</Text>",
      "meta.push(route.kind)",
      "meta.push(entry.route.kind)",
      'expectedAmount.replace("{amount}"',
      'collectedAmount.replace("{amount}"',
      'varianceAmount.replace("{amount}"',
    ]) {
      expect(app).not.toContain(literal);
    }
    expect(
      app.match(/formatMobileV2ParcelCount\([^)]*, locale\)/g),
    ).toHaveLength(3);
    expect(app.match(/formatRouteStopNumber\([^)]*, locale\)/g)).toHaveLength(
      2,
    );
    expect(app.match(/formatCodAmountLabel\([^)]*, locale\)/g)).toHaveLength(3);
    expect(
      app.match(/formatOperationalStatusChip\([^)]*, locale\)/g),
    ).toHaveLength(4);
    expect(app.match(/formatMoneyLabel\([^)]*, locale\)/g)).toHaveLength(3);
  });
});
