// #1446: the weekly schedule summary lists the shown weekdays in the UI locale, then
// "+N" for the rest as its own catalog string, so Arabic puts no "و" before the count.
// Step numbers inside an Arabic list use the locale's digits.
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

jest.mock("../../packages/ui/src/navigate", () => ({
  navigateTo: jest.fn(),
}));

import { createUiClient } from "@masarx/api";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as consoleArRaw from "../../apps/console/messages/ar.json";
import { WorkflowScheduleTriggersPanel } from "../../packages/ui/src/workflow-schedule-triggers-panel";
import { formatUiList, formatUiNumber } from "../../packages/ui/src/i18n";
import { renderWithIntl } from "./test-utils";

type MessagesImport = Record<string, unknown> | { default: Record<string, unknown> };
const arMessages = {
  ...unwrapMessagesImport(arRaw as MessagesImport),
  ...unwrapMessagesImport(consoleArRaw as MessagesImport),
};

const mockedCreateUiClient = createUiClient as unknown as jest.Mock;
const originalLocale = process.env.NEXT_PUBLIC_LOCALE;

function renderWeekly(locale: "en" | "ar", daysOfWeek: number[]) {
  process.env.NEXT_PUBLIC_LOCALE = locale;
  mockedCreateUiClient.mockReturnValue({
    runWorkflowScheduleTrigger: jest.fn(),
    createWorkflowScheduleTrigger: jest.fn(),
    updateResource: jest.fn(),
    rpc: jest.fn(),
  });
  return renderWithIntl(
    <WorkflowScheduleTriggersPanel
      workflowTemplateId="template-1"
      triggers={[
        {
          id: "trigger-weekly",
          enabled: true,
          schedule: { type: "weekly", days_of_week: daysOfWeek, at_time: "09:00", timezone: "UTC" },
          next_run_at: "2026-01-21T00:00:00Z",
        },
      ]}
      triggersTotal={1}
      appBasePath="/portal"
      capabilities={["workflow_runs.write"]}
      testIdPrefix="schedule-panel"
    />,
    { locale, ...(locale === "ar" ? { messages: arMessages } : {}) },
  );
}

afterEach(() => {
  if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
});

// Expected values are hand-written literals (QA ruling on #1446), never built with the helpers.
describe("weekly schedule weekday summary", () => {
  test("English lists three weekdays, then +2", () => {
    const { container } = renderWeekly("en", [1, 2, 3, 4, 5]);
    expect(container.textContent).toContain("Monday, Tuesday, Wednesday +2 · 09:00 · UTC");
  });

  test("Arabic lists three weekdays with the Arabic list pattern, then +N with no conjunction before it", () => {
    const { container } = renderWeekly("ar", [1, 2, 3, 4, 5]);
    // The count uses the "ar" Intl digits, which are Latin in the CI runtime (Ui Jest run 47136018870).
    expect(container.textContent).toContain("الاثنين، والثلاثاء، والأربعاء +2 · 09:00 · UTC");
    expect(container.textContent).not.toContain("و+");
  });

  test("Arabic with three weekdays or fewer has no count", () => {
    const { container } = renderWeekly("ar", [1, 2]);
    expect(container.textContent).toContain("الاثنين والثلاثاء · 09:00 · UTC");
  });
});

describe("numbers inside UI lists", () => {
  test("step numbers follow the digits of the UI's Intl locale", () => {
    // "ar" prints Latin digits in the CI runtime (Ui Jest run 47136018870); a locale with Arabic-Indic digits prints those.
    process.env.NEXT_PUBLIC_LOCALE = "ar";
    expect(formatUiList([formatUiNumber(2), formatUiNumber(5)])).toBe("2 و5");
    process.env.NEXT_PUBLIC_LOCALE = "ar-u-nu-arab";
    expect(formatUiNumber(2)).toBe("٢");
    expect(formatUiList([formatUiNumber(2), formatUiNumber(5)])).toBe("٢ و٥");
  });

  test("English step numbers keep Latin digits", () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    expect(formatUiList([formatUiNumber(2), formatUiNumber(5)])).toBe("2, 5");
  });
});
