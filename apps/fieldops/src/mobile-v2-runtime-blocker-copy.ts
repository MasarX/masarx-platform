import { getStrings, resolveLocaleCode } from "./i18n";

export type MobileV2RuntimeBlockerKind =
  | "configuration"
  | "clientCredential"
  | "mobileV2Unavailable";

export type MobileV2RuntimeBlockerCopy = {
  readonly title: string;
  readonly heading: string;
  readonly message: string;
  readonly actionLabel: string;
};

export function resolveMobileV2RuntimeBlockerCopy(input: {
  readonly kind: MobileV2RuntimeBlockerKind;
  readonly appName?: string | null;
  readonly locale?: string;
}): MobileV2RuntimeBlockerCopy {
  const copy = getStrings(resolveLocaleCode(input.locale ?? "en")).runtimeBlocker;
  const title = input.appName?.trim() || copy.defaultAppName;
  if (input.kind === "clientCredential") {
    return {
      title,
      heading: copy.clientCredentialHeading,
      message: copy.clientCredentialMessage,
      actionLabel: copy.clientCredentialAction,
    };
  }
  if (input.kind === "mobileV2Unavailable") {
    return {
      title,
      heading: copy.mobileV2UnavailableHeading,
      message: copy.mobileV2UnavailableMessage,
      actionLabel: copy.mobileV2UnavailableAction,
    };
  }
  return {
    title,
    heading: copy.configurationHeading,
    message: copy.configurationMessage,
    actionLabel: copy.configurationAction,
  };
}
