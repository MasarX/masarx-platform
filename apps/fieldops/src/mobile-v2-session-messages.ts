import type { StringsSchema } from "./i18n";

const MESSAGE_KEYS = {
  loader_role_required: "loaderRoleRequired",
  sign_in_required: "sessionSignInRequired",
  connection_required: "sessionConnectionRequired",
  device_registration_required: "readinessRegisterDevice",
  loader_bay_required: "readinessLoaderNoBay",
  pre_shift_blocked: "readinessPreShiftBlocked",
  loader_start_failed: "loaderStartFailed",
  shift_start_failed: "shiftStartFailed",
  shift_end_failed: "shiftEndFailed",
} as const satisfies Record<string, keyof StringsSchema["more"]>;

export type MobileV2SessionMessageCode = keyof typeof MESSAGE_KEYS;

export function getMobileV2SessionMessage(copy: StringsSchema["more"], code: string): string {
  if (!Object.hasOwn(MESSAGE_KEYS, code)) return copy.sessionUpdateFailed;
  return copy[MESSAGE_KEYS[code as MobileV2SessionMessageCode]];
}
