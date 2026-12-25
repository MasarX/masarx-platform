// #2222: the task box count, the loader scan confirmation and the two break-sheet
// accessibility labels come from the catalogs and pick their CLDR plural form.
// Arabic one and two name the count in the noun, so those forms carry no numeral.
import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsTemplate,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "../../../apps/fieldops/src/i18n";
import { MOBILE_V2_PREVIEW_TASKS } from "../../../apps/fieldops/src/fixtures/mobile-v2-tasks-fixtures";
import { formatMobileV2Number } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { deriveMobileV2TaskMetaLabel } from "../../../apps/fieldops/src/mobile-v2-tasks-types";

const AR_COUNTS = [0, 1, 2, 3, 11, 100] as const;
const EN_COUNTS = [1, 2] as const;
const ISOLATE = (value: string): string => `⁨${value}⁩`;

function boxLabel(count: number, locale: string): string | null {
  return deriveMobileV2TaskMetaLabel({ ...MOBILE_V2_PREVIEW_TASKS[1]!, meta: { box_count: count } }, locale);
}

function scanToast(strings: FieldOpsStrings, locale: string, count: number): string {
  return formatFieldOpsTemplate(
    selectFieldOpsPluralForm(strings.loaderScan, "actionConfirmed", locale, count),
    { action: strings === AR_STRINGS ? "تحميل" : "Load", count: formatMobileV2Number(count, locale) },
    locale,
  );
}

function breakLabel(
  strings: FieldOpsStrings,
  prefix: "startBreakA11y" | "durationOptionA11y",
  locale: string,
  minutes: number,
): string {
  return formatFieldOpsTemplate(
    selectFieldOpsPluralForm(strings.breakSheet, prefix, locale, minutes),
    { minutes: formatMobileV2Number(minutes, locale) },
    locale,
  );
}

describe("FieldOps count texts pick a plural form from the catalogs (#2222)", () => {
  test("task box count", () => {
    expect(EN_COUNTS.map((count) => boxLabel(count, "en"))).toEqual(["1 box", "2 boxes"]);
    expect(
      AR_COUNTS.map((count) =>
        selectFieldOpsPluralForm(AR_STRINGS.taskControls, "boxCount", "ar-AE", count).replace("{count}", String(count))),
    ).toEqual(["0 صناديق", "صندوق واحد", "صندوقان", "3 صناديق", "11 صندوقًا", "100 صندوق"]);
    // A task with no boxes shows no box chip, so the label starts at one box.
    expect(AR_COUNTS.slice(1).map((count) => boxLabel(count, "ar-AE"))).toEqual(
      ["صندوق واحد", "صندوقان", "3 صناديق", "11 صندوقًا", "100 صندوق"]);
    expect(boxLabel(3, "ar")).toBe("٣ صناديق");
  });

  test("loader scan confirmation", () => {
    expect(EN_COUNTS.map((count) => scanToast(EN_STRINGS, "en", count))).toEqual(
      ["Load: 1 scan saved", "Load: 2 scans saved"]);
    const action = `${ISOLATE("تحميل")}: `;
    expect(AR_COUNTS.map((count) => scanToast(AR_STRINGS, "ar-AE", count))).toEqual([
      `${action}حُفظت ${ISOLATE("0")} عمليات مسح`,
      `${action}حُفظت عملية مسح واحدة`,
      `${action}حُفظت عمليتا مسح`,
      `${action}حُفظت ${ISOLATE("3")} عمليات مسح`,
      `${action}حُفظت ${ISOLATE("11")} عملية مسح`,
      `${action}حُفظت ${ISOLATE("100")} عملية مسح`,
    ]);
  });

  test("start break accessibility label", () => {
    expect(EN_COUNTS.map((count) => breakLabel(EN_STRINGS, "startBreakA11y", "en", count))).toEqual(
      ["Start 1 minute break", "Start 2 minute break"]);
    expect(AR_COUNTS.map((count) => breakLabel(AR_STRINGS, "startBreakA11y", "ar-AE", count))).toEqual([
      `بدء استراحة لمدة ${ISOLATE("0")} دقيقة`,
      "بدء استراحة لمدة دقيقة واحدة",
      "بدء استراحة لمدة دقيقتين",
      `بدء استراحة لمدة ${ISOLATE("3")} دقائق`,
      `بدء استراحة لمدة ${ISOLATE("11")} دقيقة`,
      `بدء استراحة لمدة ${ISOLATE("100")} دقيقة`,
    ]);
    expect(breakLabel(AR_STRINGS, "startBreakA11y", "ar", 3)).toBe(`بدء استراحة لمدة ${ISOLATE("٣")} دقائق`);
  });

  test("break duration option accessibility label", () => {
    expect(EN_COUNTS.map((count) => breakLabel(EN_STRINGS, "durationOptionA11y", "en", count))).toEqual(
      ["1 minute break", "2 minute break"]);
    expect(AR_COUNTS.map((count) => breakLabel(AR_STRINGS, "durationOptionA11y", "ar-AE", count))).toEqual([
      `استراحة لمدة ${ISOLATE("0")} دقيقة`,
      "استراحة لمدة دقيقة واحدة",
      "استراحة لمدة دقيقتين",
      `استراحة لمدة ${ISOLATE("3")} دقائق`,
      `استراحة لمدة ${ISOLATE("11")} دقيقة`,
      `استراحة لمدة ${ISOLATE("100")} دقيقة`,
    ]);
  });
});
