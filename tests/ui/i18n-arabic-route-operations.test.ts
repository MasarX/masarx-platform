import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";

// Route operations workspace namespace (#712)
const NAMESPACES = ["routeOperations"] as const;

const leaves = (value: unknown, prefix = ""): [string, string][] =>
  typeof value === "string"
    ? [[prefix, value]]
    : Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
        leaves(child, prefix ? `${prefix}.${key}` : key)
      );

const arabic = Object.fromEntries(NAMESPACES.flatMap((ns) => leaves(arMessages.ui[ns], ns)));
const english = Object.fromEntries(NAMESPACES.flatMap((ns) => leaves(enMessages.ui[ns], ns)));
const placeholders = (text: string) =>
  [...new Set(Array.from(text.matchAll(/\{\s*(\w+)\s*[,}]/g), (match) => match[1]))].sort();

describe("Arabic catalog for route operations workspace", () => {
  it.each([
    ["routeOperations.errors.loadCommands", "تعذر تحميل إجراءات سير العمل لعمليات المسارات."],
    ["routeOperations.summary.timelineLanes", "مسارات الجدول الزمني"],
    ["routeOperations.summary.workflowCommands", "أوامر سير العمل"],
    ["routeOperations.lanes.openLane", "فتح المسار"],
    ["routeOperations.lanes.openLaneCommands", "فتح سير العمل ({count})"],
    ["routeOperations.monitor.title", "إعدادات مراقبة المسار الجاهزة"],
    ["routeOperations.monitor.commandRegistryWarning", "إعدادات مراقبة المسار الجاهزة غير متاحة لأن الإجراءات لم تُحمَّل ({detail})."],
    ["routeOperations.monitor.signals.enabled", "مفعّل"],
    ["routeOperations.constraints.title", "ضوابط القيود"],
    ["routeOperations.constraints.openSettingsRequests", "فتح طلبات الإعدادات"],
    ["routeOperations.experience.title", "ضوابط إثبات التسليم والعملاء"],
    ["routeOperations.experience.openTracking", "فتح مساحة التتبع"],
    ["routeOperations.board.title", "مصفوفة لوحة التوزيع"],
    ["routeOperations.board.columns.risk", "مخاطر التأخير"],
  ])("%s is Arabic", (key, expected) => {
    expect(arabic[key]).toBe(expected);
  });

  it("has Arabic text for every value that has words", () => {
    const untranslated = Object.entries(arabic)
      .filter(
        ([, value]) =>
          !/[\u0600-\u06FF]/.test(value) && /[A-Za-z]/.test(value.replace(/\{\w+\}/g, ""))
      )
      .map(([key]) => key);
    expect(untranslated).toEqual([]);
  });

  it("keeps the English keys and placeholders in each Arabic value", () => {
    expect(Object.keys(english).filter((key) => !(key in arabic))).toEqual([]);
    const mismatched = Object.keys(english).filter(
      (key) => key in arabic && placeholders(arabic[key]).join() !== placeholders(english[key]).join()
    );
    expect(mismatched).toEqual([]);
  });
});
