import type { MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import { createUiTranslator } from "../../packages/ui/src/i18n";
import arMessages from "../../packages/config/messages/ar.json";
import { parse, TYPE } from "./icu-message-arguments";

const arCounts = [0, 1, 2, 3, 11, 100];
const enCounts = [1, 2];

// Each family: [English for 1 and 2, Arabic for 0, 1, 2, 3, 11 and 100 (zero, one, two, few, many, other)].
const families: Record<string, readonly [readonly string[], readonly string[]]> = {
  "portalShipmentList.summary.count": [
    ["1 shipment", "2 shipments"],
    ["0 شحنات", "شحنة واحدة", "شحنتان", "3 شحنات", "11 شحنة", "100 شحنة"],
  ],
  "workflowStudio.triggers.schedules.intervalHours": [
    ["Every 1 hour · UTC", "Every 2 hours · UTC"],
    ["كل 0 ساعات · UTC", "كل ساعة · UTC", "كل ساعتين · UTC", "كل 3 ساعات · UTC", "كل 11 ساعة · UTC", "كل 100 ساعة · UTC"],
  ],
  "workflowStudio.triggers.schedules.intervalMinutes": [
    ["Every 1 minute · UTC", "Every 2 minutes · UTC"],
    ["كل 0 دقائق · UTC", "كل دقيقة · UTC", "كل دقيقتين · UTC", "كل 3 دقائق · UTC", "كل 11 دقيقة · UTC", "كل 100 دقيقة · UTC"],
  ],
  "workflowStudio.triggers.schedules.intervalSeconds": [
    ["Every 1 second · UTC", "Every 2 seconds · UTC"],
    ["كل 0 ثوانٍ · UTC", "كل ثانية · UTC", "كل ثانيتين · UTC", "كل 3 ثوانٍ · UTC", "كل 11 ثانية · UTC", "كل 100 ثانية · UTC"],
  ],
  "addressAutocomplete.minChars": [
    ["Type at least 1 character", "Type at least 2 characters"],
    [
      "اكتب 0 أحرف على الأقل",
      "اكتب حرفًا واحدًا على الأقل",
      "اكتب حرفين على الأقل",
      "اكتب 3 أحرف على الأقل",
      "اكتب 11 حرفًا على الأقل",
      "اكتب 100 حرف على الأقل",
    ],
  ],
  "resourceFilter.rule.valueAutocompleteHint": [
    ["Type 1+ characters to search", "Type 2+ characters to search"],
    [
      "اكتب 0 أحرف على الأقل للبحث",
      "اكتب حرفًا واحدًا على الأقل للبحث",
      "اكتب حرفين على الأقل للبحث",
      "اكتب 3 أحرف على الأقل للبحث",
      "اكتب 11 حرفًا على الأقل للبحث",
      "اكتب 100 حرف على الأقل للبحث",
    ],
  ],
};

test.each(Object.entries(families))("%s picks each plural category", (key, [en, ar]) => {
  const render = (locale: string, counts: readonly number[]) => {
    const t = createUiTranslator("ui", { locale });
    return counts.map((count) => t(key, { count, min: count, timezone: "UTC" }));
  };
  expect(render("en", enCounts)).toEqual(en);
  expect(render("ar", arCounts)).toEqual(ar);
});

// "done/total" ratios must show both numbers, so their total keeps its numeral.
const KEEPS_NUMERAL = new Set([
  "ui.dashboard.commandCenter.lanes.commands",
  "ui.dashboard.commandCenter.summary.metricReadbackPartialDetail",
  "ui.dashboard.commandCenter.degraded.metricsDetail",
]);

function arabicLeaves(value: unknown, prefix: string, out: Record<string, string>): Record<string, string> {
  if (typeof value === "string") out[prefix] = value;
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) arabicLeaves(child, `${prefix}.${key}`, out);
  }
  return out;
}

/** True when an Arabic one or two branch prints its count, or a count sits just before its own plural. */
function showsNumeralBesideOneOrTwo(elements: MessageFormatElement[]): boolean {
  return elements.some((element, index) => {
    if (element.type === TYPE.tag) return showsNumeralBesideOneOrTwo(element.children);
    if (element.type !== TYPE.plural && element.type !== TYPE.select) {
      const gap = elements[index + 1];
      const next = elements[index + 2];
      return (
        element.type === TYPE.argument &&
        gap?.type === TYPE.literal &&
        gap.value.trim() === "" &&
        next?.type === TYPE.plural &&
        next.value === element.value
      );
    }
    const isPlural = element.type === TYPE.plural;
    const options: [string, { value: MessageFormatElement[] }][] = Object.entries(element.options);
    return options.some(
      ([category, option]) =>
        (isPlural &&
          (category === "one" || category === "two") &&
          option.value.some((part) => part.type === TYPE.pound)) ||
        showsNumeralBesideOneOrTwo(option.value)
    );
  });
}

test("Arabic one and two forms name the count in the noun without a numeral", () => {
  const leaves = arabicLeaves(arMessages, "", {});
  const offenders = Object.entries(leaves)
    .map(([key, message]) => [key.slice(1), message] as const)
    .filter(([key, message]) => message.includes("plural") && !KEEPS_NUMERAL.has(key))
    .filter(([, message]) => showsNumeralBesideOneOrTwo(parse(message)))
    .map(([key]) => key);
  expect(offenders).toEqual([]);
});

test("the dual reads the dual noun alone", () => {
  const ar = createUiTranslator("ui", { locale: "ar" });
  expect(ar("routeOperations.summary.countValue", { count: 2 })).toBe("مساران");
  expect(ar("dashboard.moduleRecords", { count: 2 })).toBe("سجلان");
  expect(ar("resourceActions.bulkAction.shipments.assignRoute.confirmDescription", { count: 2 })).toBe(
    "تعيين شحنتين إلى المسار المحدد."
  );
});
