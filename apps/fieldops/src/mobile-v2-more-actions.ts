import { EN_STRINGS, type FieldOpsStrings } from "./i18n";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";

export type MobileV2MoreSupportActionId = "inbox" | "message-dispatch" | "report-incident" | "diagnostics" | "sign-out";

export interface MobileV2MoreSupportAction {
  readonly id: MobileV2MoreSupportActionId;
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly icon: MobileV2IconName;
}

/** The More support actions, labelled from the given locale catalog (English by default). */
export function resolveMobileV2MoreSupportActions(
  strings: FieldOpsStrings = EN_STRINGS,
): ReadonlyArray<MobileV2MoreSupportAction> {
  return Object.freeze<ReadonlyArray<MobileV2MoreSupportAction>>([
    Object.freeze({
      id: "inbox",
      label: strings.inboxScreen.title,
      accessibilityLabel: strings.inboxScreen.openA11y,
      icon: "bell",
    }),
    Object.freeze({
      id: "message-dispatch",
      label: strings.supportSheet.title,
      accessibilityLabel: strings.supportSheet.title,
      icon: "message",
    }),
    Object.freeze({
      id: "report-incident",
      label: strings.more.reportIncident,
      accessibilityLabel: strings.more.reportIncident,
      icon: "alert",
    }),
    Object.freeze({
      id: "diagnostics",
      label: strings.more.supportTools,
      accessibilityLabel: strings.more.openSupportTools,
      icon: "settings",
    }),
    Object.freeze({
      id: "sign-out",
      label: strings.more.signOut,
      accessibilityLabel: strings.more.signOut,
      icon: "logout",
    }),
  ]);
}

export const MOBILE_V2_MORE_SUPPORT_ACTIONS = resolveMobileV2MoreSupportActions();
