import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";

// Access and access-policy screens in Console and Portal (#712).
const NAMESPACES = ["access", "accessPolicy", "accessPolicyEditor", "accessPolicyRequest", "accessPolicyRequestPage"] as const;

// Code tokens that users type, shown as input placeholders; they stay in Latin script.
const LATIN = new Map([
  ["accessPolicyEditor.roles.add.keyPlaceholder", "example role key format"],
  ["accessPolicyEditor.capabilities.add.keyPlaceholder", "example capability key format"],
  ["accessPolicyEditor.denies.add.capabilityPlaceholder", "example capability key format"],
  ["accessPolicyRequest.scope.typePlaceholder", "scope type values the server accepts"],
]);

const leaves = (value: unknown, prefix = ""): [string, string][] =>
  typeof value === "string" ? [[prefix, value]]
    : Object.entries(value as Record<string, unknown>)
      .flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));

const arabic = Object.fromEntries(NAMESPACES.flatMap((ns) => leaves(arMessages.ui[ns], ns)));
const english = Object.fromEntries(NAMESPACES.flatMap((ns) => leaves(enMessages.ui[ns], ns)));
const placeholders = (text: string) =>
  [...new Set(Array.from(text.matchAll(/\{\s*(\w+)\s*[,}]/g), (match) => match[1]))].sort();

describe("Arabic catalog for access and access-policy screens", () => {
  it.each([
    ["access.title", "الوصول في {appLabel}"],
    ["access.labels.timezone", "المنطقة الزمنية"],
    ["access.settingsResolution", "نتيجة تحديد الإعدادات:"],
    ["accessPolicy.denied.description", "ليست لديك صلاحية عرض سياسة الوصول لهذا النطاق."],
    ["accessPolicy.request.requiresCapability", "يتطلب صلاحية {capability}."],
    ["accessPolicy.denies.title", "قواعد الرفض ({count})"],
    ["accessPolicyEditor.confirm.role.title", "إزالة الدور {label}؟"],
    ["accessPolicyEditor.roles.capabilities.fullAccess", "وصول كامل (*)"],
    ["accessPolicyEditor.denies.errors.scopeTypeRequired", "نوع النطاق مطلوب عند تحديد معرّف النطاق."],
    ["accessPolicyRequest.summary.roles", "الأدوار: +{added} / -{removed} / ~{updated}"],
    ["accessPolicyRequest.actions.submitting", "جارٍ الإرسال…"],
    ["accessPolicyRequest.effectiveFrom.label", "يسري اعتبارًا من"],
    ["accessPolicyRequestPage.blocked.title", "طلبات سياسة الوصول غير متاحة لدورك."],
    ["accessPolicyRequestPage.errors.scopeIdInvalid", "يجب أن يكون معرّف النطاق UUID صالحًا."],
  ])("translates %s", (key, expected) => {
    expect(arabic[key]).toBe(expected);
  });

  it("has Arabic text for every value that has words", () => {
    // A value with Latin words outside its placeholders and no Arabic letter is English.
    const untranslated = Object.entries(arabic)
      .filter(([key, value]) => !LATIN.has(key) && !/[؀-ۿ]/.test(value)
        && /[A-Za-z]/.test(value.replace(/\{\w+\}/g, "")))
      .map(([key]) => key);
    expect(untranslated).toEqual([]);
  });

  it("keeps the Latin code tokens identical to English", () => {
    for (const key of LATIN.keys()) expect(arabic[key]).toBe(english[key]);
  });

  it("keeps the English placeholders in each Arabic value", () => {
    const mismatched = Object.keys(english)
      .filter((key) => !(key in arabic) || placeholders(arabic[key]).join() !== placeholders(english[key]).join());
    expect(mismatched).toEqual([]);
  });
});
