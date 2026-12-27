// Start-of-day state for the driver shell: which documents the policy asks for,
// and the vehicle and safety checks ticked before the pre-shift gate.

import * as React from "react";

import { resolveLocaleCode, type FieldOpsStrings } from "./i18n";
import type { MobileV2KycDocSpec, MobileV2KycDocStatus } from "./mobile-v2-kyc-docs-screen";

/** A check configured in `mobile_pre_shift_gate_policy`, with optional Arabic text. */
export interface MobileV2PolicyItem {
  readonly id: string;
  readonly label: string;
  readonly sub: string;
  readonly labelAr?: string;
  readonly subAr?: string;
}

export interface MobileV2LocalizedPolicyItem {
  readonly id: string;
  readonly label: string;
  readonly sub: string;
}

/** Arabic text when the display language is Arabic and the policy has it, else the base text. */
export function localizeMobileV2PolicyItems(
  items: ReadonlyArray<MobileV2PolicyItem>,
  locale: string,
): ReadonlyArray<MobileV2LocalizedPolicyItem> {
  const arabic = resolveLocaleCode(locale) === "ar";
  return items.map(({ id, label, sub, labelAr, subAr }) => ({
    id,
    label: arabic && labelAr !== undefined ? labelAr : label,
    // An Arabic label never sits above English help text.
    sub: arabic && labelAr !== undefined ? subAr ?? "" : sub,
  }));
}

function docStatus(
  documents: ReadonlyArray<{ readonly docKey: string; readonly state: string }>,
  keys: ReadonlyArray<string>,
): MobileV2KycDocStatus {
  const found = documents.find((doc) => keys.includes(doc.docKey));
  if (found === undefined) return "pending";
  if (["approved", "verified", "cleared"].includes(found.state)) return "approved";
  return found.state === "rejected" ? "rejected" : "uploaded";
}

/**
 * The identity documents the policy requires, keyed as submit_fieldops_kyc_doc_v1
 * accepts them. The server counts an Iqama as the national ID too, so a policy that
 * asks for both needs one photo. No policy list asks for identity and licence.
 */
export function buildMobileV2KycDocs(
  documents: ReadonlyArray<{ readonly docKey: string; readonly state: string; readonly reviewReason?: string | null }>,
  requiredDocuments: ReadonlyArray<string>,
  strings: Pick<FieldOpsStrings, "kycDocsScreen" | "selfKyc">,
): ReadonlyArray<MobileV2KycDocSpec> {
  const needs = (name: string): boolean =>
    requiredDocuments.length === 0 || requiredDocuments.includes(name);
  const copy = strings.kycDocsScreen;
  const docs: MobileV2KycDocSpec[] = [];
  if (requiredDocuments.includes("iqama")) {
    docs.push({
      key: "iqamaDoc",
      icon: "id",
      title: copy.iqamaTitle,
      sub: copy.identityFront,
      status: docStatus(documents, ["iqamaDoc", "iqama"]),
      required: true,
    });
  } else if (needs("national_id")) {
    docs.push({
      key: "idDoc",
      icon: "doc",
      title: copy.identityTitle,
      sub: copy.identityFront,
      status: docStatus(documents, ["idDoc", "iqamaDoc", "national_id"]),
      required: true,
    });
  }
  if (needs("driving_licence")) {
    docs.push({
      key: "licenseDoc",
      icon: "doc",
      title: strings.selfKyc.licensedoc,
      sub: copy.licenceRequired,
      status: docStatus(documents, ["licenseDoc", "driving_licence"]),
      required: true,
    });
  }
  // A refused photo says why, so the driver can fix it.
  return docs.map((doc) => {
    const reason = doc.status === "rejected"
      ? documents.find((item) => item.docKey === doc.key && item.state === "rejected")?.reviewReason
      : null;
    return reason ? { ...doc, hint: copy.reviewReason.replace("{reason}", () => reason) } : doc;
  });
}

export interface MobileV2PreShiftChecks {
  readonly items: ReadonlyArray<MobileV2LocalizedPolicyItem>;
  readonly checkedIds: ReadonlyArray<string>;
  /** Every configured check is ticked, or this shift is already cleared. */
  readonly done: boolean;
  readonly toggle: (id: string) => void;
}

/** Ticks start empty for every shift, and only checks still in the policy count. */
export function useMobileV2PreShiftChecks(input: {
  readonly policyItems: ReadonlyArray<MobileV2PolicyItem> | undefined;
  readonly shiftId: string | null;
  readonly shiftCleared: boolean;
  readonly locale: string;
}): MobileV2PreShiftChecks {
  const { policyItems, shiftId, shiftCleared, locale } = input;
  const [ticks, setTicks] = React.useState<{
    readonly shiftId: string | null;
    readonly ids: ReadonlyArray<string>;
  }>({ shiftId, ids: [] });
  const items = React.useMemo(
    () => localizeMobileV2PolicyItems(policyItems ?? [], locale),
    [policyItems, locale],
  );
  const checkedIds = React.useMemo(
    () => (ticks.shiftId === shiftId
      ? items.filter((item) => ticks.ids.includes(item.id)).map((item) => item.id)
      : []),
    [items, shiftId, ticks],
  );
  const toggle = React.useCallback((id: string): void => {
    setTicks((current) => {
      const ids = current.shiftId === shiftId ? current.ids : [];
      return {
        shiftId,
        ids: ids.includes(id) ? ids.filter((entry) => entry !== id) : [...ids, id],
      };
    });
  }, [shiftId]);
  return {
    items,
    checkedIds,
    done: shiftCleared || (policyItems !== undefined && checkedIds.length === items.length),
    toggle,
  };
}
