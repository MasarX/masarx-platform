import { getStrings } from "../../../apps/fieldops/src/i18n";
import {
  getMobileV2SessionMessage,
  type MobileV2SessionMessageCode,
} from "../../../apps/fieldops/src/mobile-v2-session-messages";

const cases: Record<MobileV2SessionMessageCode, readonly [en: string, ar: string]> = {
  loader_role_required: [
    "Switch to the loader role to start a warehouse scan session",
    "بدّل إلى دور عامل التحميل لبدء جلسة مسح المستودع",
  ],
  sign_in_required: ["Sign in to manage this session", "سجّل الدخول لإدارة هذه الجلسة"],
  connection_required: ["Go online to manage this session", "اتصل بالإنترنت لإدارة هذه الجلسة"],
  device_registration_required: ["Go online and register this device", "اتصل بالإنترنت وسجّل هذا الجهاز"],
  loader_bay_required: ["No active bay is assigned for loader sessions", "لا يوجد رصيف نشط مخصّص لجلسات عامل التحميل"],
  pre_shift_blocked: [
    "Complete documents, vehicle, photos, cleaning, and pre-shift clearance before starting shift",
    "أكمل المستندات والمركبة والصور والتنظيف وتصريح ما قبل الوردية قبل بدء الوردية",
  ],
  loader_start_failed: [
    "Could not start the loader session. Check the session status before trying again",
    "تعذّر بدء جلسة عامل التحميل. تحقّق من حالة الجلسة قبل المحاولة مجددًا",
  ],
  shift_start_failed: [
    "Could not start the shift. Check the shift status before trying again",
    "تعذّر بدء الوردية. تحقّق من حالة الوردية قبل المحاولة مجددًا",
  ],
  shift_end_failed: [
    "Could not end the shift. Check the shift status before trying again",
    "تعذّر إنهاء الوردية. تحقّق من حالة الوردية قبل المحاولة مجددًا",
  ],
};

test.each(Object.entries(cases))("shows catalog text in both locales for %s", (code, [en, ar]) => {
  expect(getMobileV2SessionMessage(getStrings("en").more, code)).toBe(en);
  expect(getMobileV2SessionMessage(getStrings("ar").more, code)).toBe(ar);
});

test.each([
  ["en", "Could not update the session. Check the session status before trying again"],
  ["ar", "تعذّر تحديث الجلسة. تحقّق من حالة الجلسة قبل المحاولة مجددًا"],
] as const)("shows the %s generic text for an unknown error code", (locale, expected) => {
  const error = Object.assign(new Error("Driver shift did not confirm the open session"), { code: "constructor" });
  const message = getMobileV2SessionMessage(getStrings(locale).more, error.code);
  expect(message).toBe(expected);
  expect(message).not.toContain(error.message);
});
