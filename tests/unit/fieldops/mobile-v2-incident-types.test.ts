// Mobile V2 incident-type registry parser unit coverage.
//
// Engineering audit B1 / I2: the incident sheet's type registry was a
// PREVIEW/DEV fixture only and `submit_fieldops_incident_v1` had no
// callers. The registry now resolves via `mobile_incident_policy`; this
// suite covers the defensive parser that shape-validates the resolver
// payload before it reaches the sheet.

import {
  findMobileV2IncidentType,
  parseMobileV2IncidentType,
  parseMobileV2IncidentTypeList,
  resolveMobileV2IncidentTypeLabel,
} from "../../../apps/fieldops/src/mobile-v2-incident-types";

describe("parseMobileV2IncidentType", () => {
  test("parses a fully-specified incident type row", () => {
    const parsed = parseMobileV2IncidentType({
      id: "collision",
      label: "Vehicle collision",
      icon: "alert",
      severity: "high",
      needs: ["photo", "geo", "statement"],
    });
    expect(parsed).toEqual({
      id: "collision",
      label: "Vehicle collision",
      icon: "alert",
      severity: "high",
      needs: ["photo", "geo", "statement"],
    });
  });

  test("returns null when id or label is missing", () => {
    expect(parseMobileV2IncidentType({ label: "x", icon: "alert" })).toBeNull();
    expect(parseMobileV2IncidentType({ id: "x", icon: "alert" })).toBeNull();
  });

  test("returns null for non-object input", () => {
    expect(parseMobileV2IncidentType(null)).toBeNull();
    expect(parseMobileV2IncidentType("collision")).toBeNull();
    expect(parseMobileV2IncidentType(["collision"])).toBeNull();
  });

  test("falls back to the `alert` icon for an unknown glyph", () => {
    const parsed = parseMobileV2IncidentType({
      id: "x",
      label: "X",
      icon: "not-a-real-icon",
      severity: "low",
    });
    expect(parsed?.icon).toBe("alert");
  });

  test("falls back to `med` severity for an invalid severity", () => {
    const parsed = parseMobileV2IncidentType({
      id: "x",
      label: "X",
      icon: "alert",
      severity: "catastrophic",
    });
    expect(parsed?.severity).toBe("med");
  });

  test("drops unknown / duplicate needs entries", () => {
    const parsed = parseMobileV2IncidentType({
      id: "x",
      label: "X",
      icon: "alert",
      severity: "high",
      needs: ["photo", "photo", "call_111", "statement", 42],
    });
    expect(parsed?.needs).toEqual(["photo", "statement"]);
  });

  test("defaults needs to an empty array when absent or wrong-typed", () => {
    expect(
      parseMobileV2IncidentType({ id: "x", label: "X", icon: "alert" })?.needs,
    ).toEqual([]);
    expect(
      parseMobileV2IncidentType({
        id: "x",
        label: "X",
        icon: "alert",
        needs: "photo",
      })?.needs,
    ).toEqual([]);
  });
});

describe("parseMobileV2IncidentTypeList", () => {
  test("parses a bare array of rows", () => {
    const list = parseMobileV2IncidentTypeList([
      { id: "a", label: "A", icon: "alert", severity: "low", needs: [] },
      { id: "b", label: "B", icon: "shield", severity: "high", needs: ["statement"] },
    ]);
    expect(list.map((t) => t.id)).toEqual(["a", "b"]);
  });

  test("parses the `mobile_incident_policy` value envelope shape (types[])", () => {
    const list = parseMobileV2IncidentTypeList({
      version: 1,
      types: [
        { id: "collision", label: "Vehicle collision", icon: "alert", severity: "high", needs: ["photo"] },
      ],
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe("collision");
  });

  test("drops malformed rows but keeps valid ones", () => {
    const list = parseMobileV2IncidentTypeList([
      { id: "ok", label: "OK", icon: "alert", severity: "med", needs: [] },
      { label: "missing-id" },
      null,
      "garbage",
    ]);
    expect(list.map((t) => t.id)).toEqual(["ok"]);
  });

  test("returns a frozen empty array for a malformed payload", () => {
    const empty = parseMobileV2IncidentTypeList("nope");
    expect(empty).toEqual([]);
    expect(Object.isFrozen(empty)).toBe(true);
    expect(parseMobileV2IncidentTypeList(null)).toEqual([]);
    expect(parseMobileV2IncidentTypeList({ version: 1 })).toEqual([]);
  });

  test("parses bilingual tenant incident types from labels map and flat label_en/label_ar fields", () => {
    const list = parseMobileV2IncidentTypeList({
      version: 1,
      types: [
        {
          id: "gate_delay",
          label: "Gate delay",
          labels: { en: "Gate delay", ar: "تأخير البوابة" },
          icon: "alert",
          severity: "med",
          needs: ["statement"],
        },
        {
          id: "dock_blocked",
          label: "Dock blocked",
          label_ar: "رصيف التحميل مغلق",
          icon: "truck",
          severity: "low",
          needs: ["photo"],
        },
        {
          id: "security_hold",
          label_en: "Security hold",
          label_ar: "إيقاف أمني",
          icon: "shield",
          severity: "high",
          needs: ["statement"],
        },
        {
          id: "bcp47_type",
          labels: { "en-SA": "Customs hold", "ar-SA": "حجز جمركي" },
          icon: "flag",
          severity: "med",
          needs: [],
        },
        {
          id: "arabic_only",
          label_ar: "تأخير تفتيش",
          icon: "alert",
          severity: "low",
          needs: [],
        },
        {
          id: "blank_labels",
          label: "   ",
          labels: { en: " ", ar: "" },
          icon: "alert",
          severity: "low",
          needs: [],
        },
      ],
    });

    expect(list).toEqual([
      {
        id: "gate_delay",
        label: "Gate delay",
        labels: { en: "Gate delay", ar: "تأخير البوابة" },
        icon: "alert",
        severity: "med",
        needs: ["statement"],
      },
      {
        id: "dock_blocked",
        label: "Dock blocked",
        labels: { ar: "رصيف التحميل مغلق" },
        icon: "truck",
        severity: "low",
        needs: ["photo"],
      },
      {
        id: "security_hold",
        label: "Security hold",
        labels: { en: "Security hold", ar: "إيقاف أمني" },
        icon: "shield",
        severity: "high",
        needs: ["statement"],
      },
      {
        id: "bcp47_type",
        label: "Customs hold",
        labels: { en: "Customs hold", ar: "حجز جمركي" },
        icon: "flag",
        severity: "med",
        needs: [],
      },
      {
        id: "arabic_only",
        label: "تأخير تفتيش",
        labels: { ar: "تأخير تفتيش" },
        icon: "alert",
        severity: "low",
        needs: [],
      },
    ]);
  });
});

describe("resolveMobileV2IncidentTypeLabel (#1803)", () => {
  test("selects session locale for bilingual tenant types and falls back safely for partial or legacy rows", () => {
    const [bilingual, flatArOnly, legacyCustom, builtInDefault, builtInArOverride, arabicOnly] =
      parseMobileV2IncidentTypeList([
        {
          id: "gate_delay",
          label: "Gate delay",
          labels: { en: "Gate delay", ar: "تأخير البوابة" },
          icon: "alert",
          severity: "med",
          needs: ["statement"],
        },
        {
          id: "dock_blocked",
          label: "Dock blocked",
          label_ar: "رصيف التحميل مغلق",
          icon: "truck",
          severity: "low",
          needs: ["photo"],
        },
        {
          id: "legacy_custom",
          label: "Warehouse closure",
          icon: "flag",
          severity: "low",
          needs: ["statement"],
        },
        {
          id: "collision",
          label: "Vehicle collision",
          icon: "alert",
          severity: "high",
          needs: ["photo"],
        },
        {
          id: "breakdown",
          label: "Vehicle breakdown",
          label_ar: "عطل مركبة مخصص",
          icon: "wrench",
          severity: "med",
          needs: ["geo"],
        },
        {
          id: "arabic_only",
          label_ar: "تأخير تفتيش",
          icon: "alert",
          severity: "low",
          needs: [],
        },
      ]);

    expect(resolveMobileV2IncidentTypeLabel(bilingual!, "en-SA")).toBe("Gate delay");
    expect(resolveMobileV2IncidentTypeLabel(bilingual!, "ar-SA")).toBe("تأخير البوابة");
    expect(resolveMobileV2IncidentTypeLabel(bilingual!, "ar-AE")).toBe("تأخير البوابة");
    expect(resolveMobileV2IncidentTypeLabel(bilingual!, "fr-FR")).toBe("Gate delay");

    expect(resolveMobileV2IncidentTypeLabel(flatArOnly!, "en-SA")).toBe("Dock blocked");
    expect(resolveMobileV2IncidentTypeLabel(flatArOnly!, "ar-SA")).toBe("رصيف التحميل مغلق");

    expect(resolveMobileV2IncidentTypeLabel(legacyCustom!, "en-SA")).toBe("Warehouse closure");
    expect(resolveMobileV2IncidentTypeLabel(legacyCustom!, "ar-SA")).toBe("Warehouse closure");

    expect(resolveMobileV2IncidentTypeLabel(builtInDefault!, "en-SA")).toBe("Accident");
    expect(resolveMobileV2IncidentTypeLabel(builtInDefault!, "ar-SA")).toBe("حادث مروري");

    expect(resolveMobileV2IncidentTypeLabel(builtInArOverride!, "en-SA")).toBe("Vehicle broke down");
    expect(resolveMobileV2IncidentTypeLabel(builtInArOverride!, "ar-SA")).toBe("عطل مركبة مخصص");

    expect(resolveMobileV2IncidentTypeLabel(arabicOnly!, "ar-SA")).toBe("تأخير تفتيش");
    expect(resolveMobileV2IncidentTypeLabel(arabicOnly!, "en-SA")).toBe("تأخير تفتيش");
  });

  test("finds configured incident types by exact or case-insensitive id", () => {
    const types = parseMobileV2IncidentTypeList([
      { id: "Gate_Delay", label: "Gate delay", label_ar: "تأخير البوابة", icon: "alert", severity: "med", needs: [] },
    ]);
    expect(findMobileV2IncidentType(types, "Gate_Delay")?.id).toBe("Gate_Delay");
    expect(findMobileV2IncidentType(types, " gate_delay ")?.id).toBe("Gate_Delay");
    expect(findMobileV2IncidentType(types, "missing")).toBeUndefined();
    expect(findMobileV2IncidentType(undefined, "Gate_Delay")).toBeUndefined();
  });
});
