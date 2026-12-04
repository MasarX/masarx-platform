import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";

// Settings request, sign-in and manual review namespaces (#712)
const NAMESPACES = ["settingsRequest", "auth", "manualReview", "settingsRequestPage"] as const;

// Latin on purpose, listed by key with a reason
const LATIN_ALLOWED: Record<string, string> = {
  // A synthetic example address the user types over; it has no words to translate
  "auth.signIn.emailPlaceholder": "example email address",
};

const leaves = (value: unknown, prefix = ""): [string, string][] =>
  typeof value === "string" ? [[prefix, value]]
    : Object.entries(value as Record<string, unknown>)
      .flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));

const arabic = Object.fromEntries(NAMESPACES.flatMap((ns) => leaves(arMessages.ui[ns], ns)));
const english = Object.fromEntries(NAMESPACES.flatMap((ns) => leaves(enMessages.ui[ns], ns)));
const placeholders = (text: string) =>
  [...new Set(Array.from(text.matchAll(/\{\s*(\w+)\s*[,}]/g), (match) => match[1]))].sort();

describe("Arabic catalog for settings requests, sign-in and manual review", () => {
  it.each([
    ["settingsRequest.preview.scopeTypeLabel", "نوع النطاق"],
    ["settingsRequest.request.hint", "تُحال الطلبات عبر قائمة انتظار موافقات سير العمل."],
    ["settingsRequest.preview.settingsResolutionLabel", "نتيجة تحديد الإعدادات:"],
    ["auth.signIn.title", "تسجيل الدخول إلى {appLabel}"],
    ["auth.signIn.passwordLabel", "كلمة المرور"],
    ["auth.signIn.errors.signInFailed", "تعذّر تسجيل الدخول. حاول مرة أخرى أو تواصل مع الدعم."],
    ["auth.gate.authRequiredAction", "سجّل الدخول للمتابعة أو اطلب الوصول من مسؤول مؤسستك."],
    ["auth.gate.recommendedAction", "الإجراء الموصى به: {action}"],
    ["manualReview.form.outcome.approved", "معتمد"],
    ["manualReview.labels.assignedTo", "مُسندة إلى {assignee}"],
    ["manualReview.blocked.noPermission", "ليست لديك صلاحية البتّ في مهام المراجعة اليدوية."],
    ["settingsRequestPage.title", "طلب إعدادات {appLabel}"],
    ["settingsRequestPage.errors.scopeIdInvalid", "يجب أن يكون معرّف النطاق معرّف UUID صالحًا."],
    ["settingsRequestPage.errors.settingsRequestRpcUnavailable", "خدمة طلبات الإعدادات قيد المزامنة. أعد المحاولة بعد بضع ثوانٍ."],
  ])("%s is Arabic", (key, expected) => {
    expect(arabic[key]).toBe(expected);
  });

  it("has Arabic text for every value that has words", () => {
    // A value with Latin words outside its placeholders and no Arabic letter is English
    const untranslated = Object.entries(arabic)
      .filter(([key, value]) => !(key in LATIN_ALLOWED) && !/[\u0600-\u06FF]/.test(value)
        && /[A-Za-z]/.test(value.replace(/\{\w+\}/g, "")))
      .map(([key]) => key);
    expect(untranslated).toEqual([]);
  });

  it("keeps the English keys and placeholders in each Arabic value", () => {
    expect(Object.keys(english).filter((key) => !(key in arabic))).toEqual([]);
    const mismatched = Object.keys(english)
      .filter((key) => key in arabic && placeholders(arabic[key]).join() !== placeholders(english[key]).join());
    expect(mismatched).toEqual([]);
  });
});
