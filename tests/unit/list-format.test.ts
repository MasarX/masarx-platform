import { formatList } from "@masarx/config";

describe("formatList", () => {
  test("English lists keep the Latin comma", () => {
    expect(formatList(["Profile", "Branches", "Zones"], "en")).toBe("Profile, Branches, Zones");
    expect(formatList(["Profile", "Branches"], "en")).toBe("Profile, Branches");
    expect(formatList(["Photo", "Signature", "ID"], "en", "conjunction")).toBe("Photo, Signature, and ID");
  });

  test("Arabic lists use the Arabic comma and conjunction, never a Latin comma", () => {
    const three = formatList(["الملف", "الفروع", "المناطق"], "ar");
    expect(three).toBe("الملف، والفروع، والمناطق");
    expect(three).not.toContain(",");
    expect(formatList(["الملف", "الفروع"], "ar-SA")).toBe("الملف والفروع");
  });

  test("without Intl.ListFormat (Hermes) the separator still follows the language", () => {
    const intl = Intl as { ListFormat?: unknown };
    const original = intl.ListFormat;
    delete intl.ListFormat;
    try {
      expect(formatList(["أ", "ب"], "ar")).toBe("أ، ب");
      expect(formatList(["A", "B"], "en")).toBe("A, B");
    } finally {
      intl.ListFormat = original;
    }
  });
});
