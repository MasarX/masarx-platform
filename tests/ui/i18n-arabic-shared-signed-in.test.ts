import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";

// Shared namespaces behind the signed-in resource views in Console and Portal (#712).
const NAMESPACES = [
  "appShell", "common", "context", "contextStrip", "datePicker", "feedback", "navigation", "resourceActions",
  "resourceDetail", "resourceDownload", "resourceFilter", "resourceImport", "resourcePage", "resourceTable",
  "theme", "toast",
] as const;

// Still English on purpose: tests/ui/i18n.test.ts:27 and :181 pin these until QA approves the new cases (#712).
const PINNED = new Set([
  "common.workflowFirst",
  "contextStrip.copyAria",
  "resourcePage.blocked.action",
  "resourcePage.blocked.title",
  "resourceTable.paging.title",
]);

const leaves = (value: unknown, prefix = ""): [string, string][] =>
  typeof value === "string" ? [[prefix, value]]
    : Object.entries(value as Record<string, unknown>)
      .flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));

const arabic = Object.fromEntries(NAMESPACES.flatMap((ns) => leaves(arMessages.ui[ns], ns)));
const english = Object.fromEntries(NAMESPACES.flatMap((ns) => leaves(enMessages.ui[ns], ns)));
const placeholders = (text: string) =>
  [...new Set(Array.from(text.matchAll(/\{\s*(\w+)\s*[,}]/g), (match) => match[1]))].sort();

describe("Arabic catalog for shared signed-in views", () => {
  it("has Arabic text for every value that has words", () => {
    // A value with Latin words outside its placeholders and no Arabic letter is English.
    const untranslated = Object.entries(arabic)
      .filter(([key, value]) => !PINNED.has(key) && !/[\u0600-\u06FF]/.test(value)
        && /[A-Za-z]/.test(value.replace(/\{\w+\}/g, "")))
      .map(([key]) => key);
    expect(untranslated).toEqual([]);
  });

  it("keeps the English placeholders in each Arabic value", () => {
    const mismatched = Object.keys(english)
      .filter((key) => key in arabic && placeholders(arabic[key]).join() !== placeholders(english[key]).join());
    expect(mismatched).toEqual([]);
  });
});
