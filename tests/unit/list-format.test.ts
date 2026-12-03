import { formatList, joinFields } from "@masarx/config";
import { AR_STRINGS, EN_STRINGS, formatFieldOpsList } from "../../apps/fieldops/src/i18n";

// Expected values are hand-written literals (CLDR "unit" lists, as the Ui Jest run printed them), never built with Intl or the helper.
describe("formatList", () => {
  test("English lists of 0, 1, 2 and 3 items keep the Latin comma", () => {
    expect(formatList([], "en")).toBe("");
    expect(formatList(["Profile"], "en")).toBe("Profile");
    expect(formatList(["Profile", "Branches"], "en")).toBe("Profile, Branches");
    expect(formatList(["Profile", "Branches", "Zones"], "en")).toBe("Profile, Branches, Zones");
  });

  test("Arabic lists of 0, 1, 2 and 3 items use the Arabic comma and conjunction, never a Latin comma", () => {
    expect(formatList([], "ar")).toBe("");
    expect(formatList(["الملف"], "ar")).toBe("الملف");
    expect(formatList(["الملف", "الفروع"], "ar-SA")).toBe("الملف والفروع");
    const three = formatList(["الملف", "الفروع", "المناطق"], "ar");
    expect(three).toBe("الملف، والفروع، والمناطق");
    expect(three).not.toContain(",");
  });

  test("callers get the unit style: a run of separate values, not an English sentence with 'and'", () => {
    // Every caller lists separate values (statuses, documents, failed reads, ids), so the helper has one style.
    expect(formatList(["Photo", "Signature", "ID"], "en")).toBe("Photo, Signature, ID");
    expect(formatList(["Photo", "Signature"], "en")).toBe("Photo, Signature");
  });

  test("items that are not strings are shown as Array#join showed them instead of throwing", () => {
    // Callers pass JSON arrays typed as string[] but never checked, such as capabilities_requested.
    const untrusted = [7, true, null, undefined, "C"] as unknown as string[];
    expect(() => formatList(untrusted, "en")).not.toThrow();
    expect(formatList(untrusted, "en")).toBe("7, true, , , C");
    expect(formatList([7, "ب"] as unknown as string[], "ar")).toBe("7 وب");
  });
});

describe("joinFields (distinct fields of one record, not a list)", () => {
  test("English keeps the separator and the fields as they are", () => {
    expect(joinFields(["Fast Fleet", "fast-fleet"], " | ", "en")).toBe("Fast Fleet | fast-fleet");
    expect(joinFields(["Postgis", "Osrm"], " / ", "en-US")).toBe("Postgis / Osrm");
    expect(joinFields([], " | ", "en")).toBe("");
  });

  test("Arabic isolates each field so a Latin code keeps its place beside Arabic text", () => {
    expect(joinFields(["أسطول سريع", "fast-fleet"], " | ", "ar")).toBe("\u2068أسطول سريع\u2069 | \u2068fast-fleet\u2069");
    expect(joinFields(["Postgis", "Osrm"], " / ", "ar-SA")).toBe("\u2068Postgis\u2069 / \u2068Osrm\u2069");
    expect(joinFields([], " | ", "ar")).toBe("");
  });
});

describe("FieldOps lists (formatFieldOpsList)", () => {
  const cases = () => {
    expect(formatFieldOpsList([], AR_STRINGS)).toBe("");
    expect(formatFieldOpsList(["الصورة"], AR_STRINGS)).toBe("الصورة");
    expect(formatFieldOpsList(["الصورة", "التوقيع"], AR_STRINGS)).toBe("الصورة والتوقيع");
    expect(formatFieldOpsList(["الصورة", "التوقيع", "الهوية"], AR_STRINGS)).toBe("الصورة، والتوقيع، والهوية");
    expect(formatFieldOpsList([], EN_STRINGS)).toBe("");
    expect(formatFieldOpsList(["Photo"], EN_STRINGS)).toBe("Photo");
    expect(formatFieldOpsList(["Photo", "Signature"], EN_STRINGS)).toBe("Photo, Signature");
    expect(formatFieldOpsList(["Photo", "Signature", "ID"], EN_STRINGS)).toBe("Photo, Signature, ID");
    expect(formatFieldOpsList([3, "ب"] as unknown as string[], AR_STRINGS)).toBe("3 وب");
  };

  test("with Intl.ListFormat, as on the web", cases);

  test("without Intl.ListFormat (Hermes), the catalog separators give the same Arabic and English text", () => {
    const intl = Intl as { ListFormat?: unknown };
    const original = intl.ListFormat;
    delete intl.ListFormat;
    try {
      expect((Intl as { ListFormat?: unknown }).ListFormat).toBeUndefined();
      cases();
    } finally {
      intl.ListFormat = original;
    }
  });
});
