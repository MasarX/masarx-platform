// #984: delivery handover mode for the V2 POD wizard. The mode list is the
// `delivery_handover_mode` lookup (active, effective rows only, filtered by
// the server reader), and the signature rule is the one the older composer
// uses, imported from mobile-composer-pod so both shells agree.

import type { FieldOpsStrings } from "./i18n";
import { resolveComposerSignatureRequired } from "./mobile-composer-pod";
import type { MobileV2PodMethod } from "./mobile-v2-pod-policy";
import type { MobileV2LookupValue } from "./mobile-v2-rpc-hooks";

export const MOBILE_V2_HANDOVER_MODE_CATEGORY = "delivery_handover_mode";

/** The picked mode while the lookup still lists it, else the lookup default, else none. */
export function resolveMobileV2HandoverMode(
  modes: ReadonlyArray<MobileV2LookupValue>,
  picked: string | null,
): string | null {
  if (picked !== null && modes.some((mode) => mode.value === picked)) return picked;
  return modes.find((mode) => mode.isDefault === true)?.value ?? null;
}

// The labels the lookup ships with. A row still carrying its shipped label shows
// this app's own words; a label the tenant changed is shown as written.
const SHIPPED_MODES: Readonly<Record<string, readonly [string, keyof FieldOpsStrings["pod"], keyof FieldOpsStrings["pod"]]>> = {
  named_recipient: ["Named Recipient", "modeRecipient", "modeRecipientSub"],
  recipient_class: ["Recipient Class", "modeReception", "modeReceptionSub"],
  safe_drop: ["Safe Drop", "modeSafePlace", "modeSafePlaceSub"],
  locker: ["Locker", "modeLocker", "modeLockerSub"],
  mailroom: ["Mailroom", "modeMailroom", "modeMailroomSub"],
};

/** The shipped list, for the showcase only. */
export const MOBILE_V2_PREVIEW_HANDOVER_MODES: ReadonlyArray<MobileV2LookupValue> = Object.entries(SHIPPED_MODES)
  .map(([value, [label]]) => ({ value, label, ...(value === "named_recipient" ? { isDefault: true as const } : {}), metadata: {} }));

export function localizeMobileV2HandoverModes(
  modes: ReadonlyArray<MobileV2LookupValue>,
  strings: FieldOpsStrings["pod"],
): ReadonlyArray<MobileV2LookupValue> {
  return modes.map((mode) => {
    const shipped = Object.hasOwn(SHIPPED_MODES, mode.value) ? SHIPPED_MODES[mode.value] : undefined;
    return shipped !== undefined && mode.label === shipped[0]
      ? { ...mode, label: strings[shipped[1]], description: strings[shipped[2]] }
      : mode;
  });
}

/** Policy steps, plus the signature step when the chosen mode requires one. */
export function resolveMobileV2PodSteps(input: {
  readonly methods: ReadonlyArray<MobileV2PodMethod>;
  readonly handoverMode: string | null;
  readonly handoverModes: ReadonlyArray<MobileV2LookupValue>;
}): ReadonlyArray<MobileV2PodMethod> {
  const signatureRequired = resolveComposerSignatureRequired({
    podRequirements: { signature_required: input.methods.includes("sig") },
    handoverMode: input.handoverMode,
    handoverModes: [...input.handoverModes],
  });
  return signatureRequired && !input.methods.includes("sig")
    ? Object.freeze([...input.methods, "sig" as const])
    : input.methods;
}

export interface MobileV2PodProofRefusal {
  readonly kind: "handover_mode" | "signature" | "recipient_code";
  readonly message: string;
}

// The server gives these refusals no code of their own, so they are told
// apart by text. The recipient-code text is the contract pinned by
// supabase/tests/pgtap/0zr_fieldops_mobile_v2_write_rpcs_pack.sql;
// #1771 adds stable codes, and this resolver switches to them when it lands.
const MOBILE_V2_POD_SIGNATURE_REFUSAL = /signature|\bsig\b/i;
const MOBILE_V2_POD_RECIPIENT_CODE_REFUSAL = "submit_fieldops_proof_v1: otp POD proof did not match backend OTP";

/**
 * Maps the proof RPC's handover, signature and recipient-code refusals
 * (SQLSTATE 23514) to translated text with its recovery step. Anything else
 * returns null so the caller shows its translated generic message.
 */
export function resolveMobileV2PodProofRefusal(
  error: unknown,
  strings: FieldOpsStrings["pod"],
): MobileV2PodProofRefusal | null {
  const typed = (error ?? {}) as { readonly code?: unknown; readonly details?: unknown; readonly message?: unknown };
  if (typed.code !== "23514") return null;
  if (typed.details === "fieldops_handover_mode_invalid") {
    return { kind: "handover_mode", message: strings.handoverModeRefused };
  }
  const message = typeof typed.message === "string" ? typed.message : "";
  // endsWith: the RPC client prefixes the server text with the call name.
  if (message.endsWith(MOBILE_V2_POD_RECIPIENT_CODE_REFUSAL)) {
    return { kind: "recipient_code", message: strings.recipientCodeRefused };
  }
  return MOBILE_V2_POD_SIGNATURE_REFUSAL.test(message) ? { kind: "signature", message: strings.signatureRefused } : null;
}
