import * as React from "react";
import { Text as NativeText } from "react-native";

import { getStrings, resolveLocaleCode } from "./i18n";
import { StatusText } from "./mobile-status-announcement";
import type { MobilePlatform } from "./mobile-shell-policy";
import { FxButton, FxCol } from "./mobile-v2-primitives";
import { mobileV2StopScanTapTarget, resolveMobileV2StopScanModes } from "./mobile-v2-stop-parcel-scan";
import { createFieldOpsText } from "./mobile-v2-text";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

type ScanPolicyQuery = {
  readonly data: Readonly<Record<string, unknown>> | undefined;
  readonly isError: boolean;
  readonly isPaused: boolean;
  readonly refetch: (options: { readonly cancelRefetch: false }) => Promise<{ readonly isError: boolean }>;
};

export interface MobileV2ScanPolicyNotice {
  readonly status: "pending" | "offline" | "failed" | "retrying" | "retry_failed";
  readonly retrying: boolean;
  readonly onRetry: () => void;
}

export function useMobileV2ScanPolicyControls(query: ScanPolicyQuery, platform: MobilePlatform, online: boolean) {
  const { data } = query;
  const modes = React.useMemo(() => resolveMobileV2StopScanModes(data, platform), [data, platform]);
  const target = mobileV2StopScanTapTarget(modes, data === undefined ? "unknown" : "loaded");
  const [retryState, setRetryState] = React.useState<"idle" | "fetching" | "failed">("idle");
  const retryInFlight = React.useRef(false);

  async function retryPolicy(): Promise<void> {
    if (retryInFlight.current) return;
    retryInFlight.current = true;
    setRetryState("fetching");
    try {
      // Join an initial load that is already in flight
      const result = await query.refetch({ cancelRefetch: false });
      setRetryState(result.isError ? "failed" : "idle");
    } catch {
      setRetryState("failed");
    } finally {
      retryInFlight.current = false;
    }
  }

  const retrying = retryState === "fetching";
  const notice: MobileV2ScanPolicyNotice | undefined = target === "unavailable" ? {
    status: !online || query.isPaused ? "offline"
      : retrying ? "retrying"
      : retryState === "failed" ? "retry_failed"
      : query.isError ? "failed"
      : "pending",
    retrying,
    onRetry: () => { void retryPolicy(); },
  } : undefined;
  return { modes, target, notice };
}

export function MobileV2ScanPolicyFeedback({ notice, theme, locale }: {
  readonly notice: MobileV2ScanPolicyNotice;
  readonly theme: MobileV2Theme;
  readonly locale?: string;
}): React.ReactElement {
  const copy = getStrings(resolveLocaleCode(locale)).pickupDetail;
  const details = {
    pending: null,
    offline: copy.scanPolicyOffline,
    failed: copy.scanPolicyFailed,
    retrying: copy.scanPolicyLoading,
    retry_failed: copy.scanPolicyRetryFailed,
  }[notice.status];
  const style = { fontFamily: MOBILE_V2_FONT_SANS, color: theme.muted, fontSize: MOBILE_V2_TYPE_SIZES.body };

  return (
    <FxCol gap={MOBILE_V2_SPACING.md}>
      {details === null ? null : <Text style={style}>{copy.scanPolicyUnavailable}</Text>}
      <StatusText
        style={style}
        politeness={notice.status === "failed" || notice.status === "retry_failed" ? "assertive" : "polite"}
      >
        {details ?? copy.scanPolicyUnavailable}
      </StatusText>
      <FxButton theme={theme} variant="ghost" size="md" icon="refresh" onPress={notice.onRetry} disabled={notice.retrying}>
        {copy.scanPolicyRetry}
      </FxButton>
    </FxCol>
  );
}
