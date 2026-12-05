import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";

// Workflow Studio flow connection, run preview, run inspector and status namespaces (#712)
const NAMESPACES = ["workflowStudio"] as const;

// Machine identifier placeholders and format acronyms kept in Latin on purpose
const LATIN_ALLOWED: Record<string, string> = {
  "workflowStudio.create.fields.namePlaceholder": "machine workflow slug example",
  "workflowStudio.overlapExplorer.filters.sourcePlaceholder": "machine field identifier example",
  "workflowStudio.overlapExplorer.filters.eventPlaceholder": "machine event field name example",
  "workflowStudio.triggers.workflowRuns.editor.statusesPlaceholder": "machine status tokens",
  "workflowStudio.steps.builder.add.fields.handlerPlaceholder": "machine handler key identifier",
  "workflowStudio.steps.builder.editor.routing.fields.nextOperationPlaceholder": "machine operation identifier",
  "workflowStudio.steps.builder.editor.routing.fields.nextPriorityPlaceholder": "machine priority field identifier",
  "workflowStudio.steps.builder.editor.routing.fields.nextDelayPlaceholder": "machine delay field identifier",
  "workflowStudio.steps.builder.editor.metadata.modes.json": "data format acronym",
};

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

describe("Arabic catalog for Workflow Studio flow and run inspector", () => {
  it.each([
    ["workflowStudio.steps.flow.connect.start", "اسحب للربط"],
    ["workflowStudio.steps.flow.connect.clearConfirm.title", "فصل التوجيه؟"],
    ["workflowStudio.steps.flow.connect.toast.connected", "تم ربط العملية التالية بـ {value}."],
    ["workflowStudio.steps.flow.runPreview.label", "معاينة التشغيل"],
    ["workflowStudio.steps.flow.runPreview.openRun", "فتح التشغيل"],
    ["workflowStudio.steps.flow.runInspector.title", "فاحص التشغيل"],
    ["workflowStudio.steps.flow.runInspector.createdAt", "تاريخ الإنشاء: {value}"],
    ["workflowStudio.steps.flow.runInspector.outputs.title", "المخرجات"],
    ["workflowStudio.steps.flow.runInspector.logs.title", "سجلات التشغيل"],
    ["workflowStudio.steps.flow.runInspector.logs.step.decisionLogLabel", "سجل القرارات"],
    ["workflowStudio.steps.flow.runInspector.steps.index", "الخطوة {index}"],
    ["workflowStudio.steps.flow.status.pending", "قيد الانتظار"],
    ["workflowStudio.steps.flow.status.completed", "مكتمل"],
    ["workflowStudio.steps.builder.badges.enabled", "مفعّل={value}"],
  ])("%s is Arabic", (key, expected) => {
    expect(arabic[key]).toBe(expected);
  });

  it("has Arabic text for every value that has user-facing words", () => {
    const untranslated = Object.entries(arabic)
      .filter(
        ([key, value]) =>
          !(key in LATIN_ALLOWED) &&
          !/[\u0600-\u06FF]/.test(value) &&
          /[A-Za-z]/.test(value.replace(/\{\w+\}/g, ""))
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
