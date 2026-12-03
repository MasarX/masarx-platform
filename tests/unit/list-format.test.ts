import { formatList } from "@masarx/config";

// Expected values are hand-written literals (CLDR "unit" lists, as the Ui Jest run printed them), never built with Intl.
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
    // Every caller lists separate values (statuses, documents, failed reads, ids), so none passes a type.
    expect(formatList(["Photo", "Signature", "ID"], "en")).toBe(formatList(["Photo", "Signature", "ID"], "en", "unit"));
    expect(formatList(["Photo", "Signature", "ID"], "en")).not.toContain(" and ");
    expect(formatList(["Photo", "Signature", "ID"], "en", "conjunction")).toBe("Photo, Signature, and ID");
    expect(formatList(["Photo", "Signature"], "en", "conjunction")).toBe("Photo and Signature");
  });

  test("without Intl.ListFormat (Hermes) the separator still follows the language", () => {
    const intl = Intl as { ListFormat?: unknown };
    const original = intl.ListFormat;
    delete intl.ListFormat;
    try {
      expect(formatList([], "ar")).toBe("");
      expect(formatList(["أ"], "ar")).toBe("أ");
      expect(formatList(["أ", "ب"], "ar")).toBe("أ، ب");
      expect(formatList(["A", "B", "C"], "en")).toBe("A, B, C");
    } finally {
      intl.ListFormat = original;
    }
  });
});
