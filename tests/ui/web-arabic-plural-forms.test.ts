import type { MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import arMessages from "../../packages/config/messages/ar.json";
import consoleAr from "../../apps/console/messages/ar.json";
import portalAr from "../../apps/portal/messages/ar.json";
import { parse, TYPE } from "./icu-message-arguments";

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

/** True when a branch prints the count it selects on: `#`, the argument itself, or either inside a tag. */
function printsOwnCount(parts: MessageFormatElement[], name: string): boolean {
  return parts.some((part) =>
    part.type === TYPE.pound ||
    ((part.type === TYPE.argument || part.type === TYPE.number) && part.value === name) ||
    (part.type === TYPE.tag && printsOwnCount(part.children, name))
  );
}

/** True when an Arabic one or two branch prints its count, or a count sits just before its own plural. */
function showsNumeralBesideOneOrTwo(elements: MessageFormatElement[]): boolean {
  return elements.some((element, index) => {
    if (element.type === TYPE.tag) return showsNumeralBesideOneOrTwo(element.children);
    if (element.type !== TYPE.plural && element.type !== TYPE.select) {
      const gap = elements[index + 1];
      const next = elements[index + 2];
      return (
        (element.type === TYPE.argument || element.type === TYPE.number) &&
        gap?.type === TYPE.literal &&
        gap.value.trim() === "" &&
        next?.type === TYPE.plural &&
        next.value === element.value
      );
    }
    const isPlural = element.type === TYPE.plural;
    const name = element.value;
    const options: [string, { value: MessageFormatElement[] }][] = Object.entries(element.options);
    return options.some(
      ([category, option]) =>
        (isPlural &&
          ["one", "two", "=1", "=2"].includes(category) &&
          printsOwnCount(option.value, name)) ||
        showsNumeralBesideOneOrTwo(option.value)
    );
  });
}

test("Arabic one and two forms name the count in the noun without a numeral", () => {
  const catalogs = [
    ["", arMessages],
    ["apps/console:", consoleAr],
    ["apps/portal:", portalAr],
  ] as const;
  const scanned = catalogs
    .flatMap(([source, catalog]) =>
      Object.entries(arabicLeaves(catalog, "", {})).map(([key, message]) => [`${source}${key.slice(1)}`, message] as const)
    )
    .filter(([key, message]) => message.includes("plural") && !KEEPS_NUMERAL.has(key));
  const offenders = scanned
    .filter(([, message]) => showsNumeralBesideOneOrTwo(parse(message)))
    .map(([key]) => key);
  expect(scanned.length).toBeGreaterThanOrEqual(80);
  expect(offenders).toEqual([]);
});

test("the guard flags every way a one or two branch prints its count", () => {
  for (const message of [
    "{count, plural, one {# مسار} other {# مسار}}",
    "{count, plural, two {{count} مساران} other {# مسار}}",
    "{count, plural, two {<b>#</b> مساران} other {# مسار}}",
    "{count, plural, =2 {# مساران} other {# مسار}}",
    "{count, number} {count, plural, two {مساران} other {مسار}}",
  ]) {
    expect(showsNumeralBesideOneOrTwo(parse(message))).toBe(true);
  }
  for (const message of [
    "{count, plural, one {مسار واحد} two {مساران} other {# مسار}}",
    "{lanes} من أصل {total, plural, two {مسارين} other {# مسار}}",
  ]) {
    expect(showsNumeralBesideOneOrTwo(parse(message))).toBe(false);
  }
});
