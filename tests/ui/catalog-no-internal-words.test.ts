import sharedAr from "../../packages/config/messages/ar.json";
import sharedEn from "../../packages/config/messages/en.json";
import consoleAr from "../../apps/console/messages/ar.json";
import consoleEn from "../../apps/console/messages/en.json";
import portalAr from "../../apps/portal/messages/ar.json";
import portalEn from "../../apps/portal/messages/en.json";

// Visible copy uses plain operator language, never system internals (#723 rule, #2318). This sibling of
// the #2140 identifier guard rejects the #723 words (backend, RPC, API, readback, registry), plus RLS
// and "UI rows", in the shared, Console and Portal catalogs. The English words are matched in every
// locale because the Arabic catalogs carried them as Latin text; the Arabic phrases are the
// catalogs' own former translations of "UI registry", "read registry", "command registry",
// "registry readback", "UI rows", "UI read registry", "backend reference", "backend processing" and "API".

const CATALOGS = {
  "packages/config/messages/en.json": sharedEn,
  "packages/config/messages/ar.json": sharedAr,
  "apps/console/messages/en.json": consoleEn,
  "apps/console/messages/ar.json": consoleAr,
  "apps/portal/messages/en.json": portalEn,
  "apps/portal/messages/ar.json": portalAr,
} as const;

const INTERNAL_WORDS = /\b(?:backends?|RPCs?|APIs?|RLS|readbacks?|registry|registries|UI rows?)\b/gi;
const INTERNAL_PHRASES_AR =
  /سجل الواجهة|سجل قراءة الواجهة|سجل القراءة|سجل الأوامر|قراءة السجل|صفوف الواجهة|المرجع الخلفي|المعالجة الخلفية|واجهة برمجة التطبيقات|واجهة البرمجة/g;
const API_WORD = /\bAPIs?\b|واجهة برمجة التطبيقات/gi;
// ICU argument names (`{count, plural, ...}`, `{detail}`) are not shown, so they are removed first.
const ICU_ARGUMENT = /\{\s*[A-Za-z_]\w*\s*(?=[,}])/g;

// Reviewed exceptions, by catalog key in every locale. Each one allows only the word "API" (and its
// Arabic name): on these integration-staff pages it names a connection type the user configures, not a
// system internal. Any other internal word in these keys still fails. Keep this list small.
const API_ALLOWED: Record<string, string> = {
  "ui.automationMarketplace.options.api_key": "Automation marketplace: the credential type an integration admin picks.",
  "ui.mappingStudio.page.artifacts.api_outbound": "Mapping studio: the outbound connection artifact type.",
  "ui.mappingStudio.page.pluginKindApi": "Mapping studio: the API plugin kind.",
  "ui.mappingStudio.openApiPreview.title": "Mapping studio: preview of the outbound call an integration admin configures.",
  "ui.mappingStudio.portalEntry.start.body": "Mapping studio: introduction listing the supported flow types.",
  "ui.workflowStudio.steps.flow.runInspector.provenance.sources.api":
    "Workflow run inspector: the run came from a client system call.",
  "observability.workflowRun.provenance.sources.api": "Console and Portal workflow run inspector: the run came from a client system call.",
};

function leaves(value: unknown, prefix = ""): Array<[string, string]> {
  if (typeof value === "string") return [[prefix, value]];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));
}

function internalWords(text: string): string[] {
  const shown = text.replace(ICU_ARGUMENT, "{");
  return [...(shown.match(INTERNAL_WORDS) ?? []), ...(shown.match(INTERNAL_PHRASES_AR) ?? [])];
}

function disallowedWords(key: string, text: string): string[] {
  return internalWords(key in API_ALLOWED ? text.replace(API_WORD, "") : text);
}

describe("user-facing catalog copy has no internal words (#723, #2318)", () => {
  it.each(Object.entries(CATALOGS))("%s", (_name, catalog) => {
    const found = leaves(catalog)
      .map(([key, value]) => ({ key, words: disallowedWords(key, value) }))
      .filter(({ words }) => words.length > 0);
    expect(found).toEqual([]);
  });

  it("keeps every allowlist entry in use", () => {
    const allLeaves = Object.values(CATALOGS).flatMap((catalog) => leaves(catalog));
    const stale = Object.keys(API_ALLOWED).filter((key) =>
      !allLeaves.some(([leafKey, value]) => leafKey === key && internalWords(value).length > 0));
    expect(stale).toEqual([]);
  });

  it.each([
    ["Operator lanes, queue counts, command coverage, and registry readback from UI rows.", ["registry", "readback", "UI rows"]],
    ["Registry readback", ["Registry", "readback"]],
    ["Route operations context resolved from navigation and registry rows.", ["registry"]],
    ["Workflow exception inbox built from navigation + registry rows.", ["registry"]],
    ["Confirm UI context RPCs, navigation rows, and RLS policies are provisioned for this scope.", ["RPCs", "RLS"]],
    ["Saved and confirmed by backend readback.", ["backend", "readback"]],
    ["Request creation failed before reaching the API.", ["API"]],
    ["Command and read registries responded.", ["registries"]],
    ["مسارات المشغلين، أعداد الصفوف، تغطية الأوامر، وقراءة السجلات من صفوف الواجهة.", ["قراءة السجل", "صفوف الواجهة"]],
    ["تأكد من تجهيز RPC قراءة الواجهة وسياسات RLS.", ["RPC", "RLS"]],
    ["لم يُرجع سجل قراءة الواجهة أي موارد.", ["سجل قراءة الواجهة"]],
    ["تعذّر إنشاء الطلب قبل الوصول إلى واجهة برمجة التطبيقات.", ["واجهة برمجة التطبيقات"]],
  ] as Array<[string, string[]]>)("flags %s", (text, words) => {
    expect(internalWords(text)).toEqual(expect.arrayContaining(words));
  });

  it.each([
    "Today's work: the lanes you can open, their queues and the actions you can take.",
    "{count, plural, one {Some data didn't load (# item). Try again.} other {Some data didn't load (# items). Try again.}}",
    "Rapid dispatch: {apiKey} is an argument name, not shown text.",
    "Open shipment records to check labels, status, and tasks.",
    "افتح سجلات الشحنات لمراجعة الملصقات والحالة والمهام.",
  ])("does not flag %s", (text) => {
    expect(internalWords(text)).toEqual([]);
  });

  it("allows only the API word in an allowlisted key", () => {
    expect(disallowedWords("ui.mappingStudio.page.pluginKindApi", "API")).toEqual([]);
    expect(disallowedWords("ui.mappingStudio.page.pluginKindApi", "API registry")).toEqual(["registry"]);
    expect(disallowedWords("ui.dashboard.commandCenter.description", "API")).toEqual(["API"]);
  });
});
