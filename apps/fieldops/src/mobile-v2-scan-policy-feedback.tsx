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
  readonly status: "pending" | "offline" | "failed" | "retrying" | "retry_failed" | "offline_retry_failed";
  readonly retrying: boolean;
  /** Counts Retry taps, so an attempt that ends with the same message is announced again */
  readonly attempt?: number;
  readonly onRetry: () => void;
}

export function useMobileV2ScanPolicyControls(
  query: ScanPolicyQuery,
  platform: MobilePlatform,
  online: boolean,
  queryScope: string,
) {
  const { data } = query;
  const loaded = data !== undefined;
  const modes = React.useMemo(() => resolveMobileV2StopScanModes(data, platform), [data, platform]);
  const target = mobileV2StopScanTapTarget(modes, loaded ? "loaded" : "unknown");
  const offline = !online || query.isPaused;
  // A load, scope or connectivity change retires the previous Retry, including any late result
  const scope = React.useMemo(() => ({ queryScope, loaded, offline }), [queryScope, loaded, offline]);
  const [retry, setRetry] = React.useState<{ scope: typeof scope; status: "fetching" | "failed"; attempt: number }>();
  const retryInFlight = React.useRef<typeof scope | undefined>(undefined);
  const attempts = React.useRef(0);

  async function retryPolicy(): Promise<void> {
    if (retryInFlight.current === scope && !offline) return;
    retryInFlight.current = scope;
    const attempt = ++attempts.current;
    setRetry({ scope, status: "fetching", attempt });
    let failed: boolean;
    try {
      // Join an initial load that is already in flight
      const request = query.refetch({ cancelRefetch: false });
      if (offline) {
        // Offline, a native fetch fails fast and a paused web fetch waits for the network, so this tap fails now
        request.catch(() => undefined);
        failed = true;
      } else {
        failed = (await request).isError;
      }
    } catch {
      failed = true;
    }
    if (retryInFlight.current === scope) {
      retryInFlight.current = undefined;
      setRetry(failed ? { scope, status: "failed", attempt } : undefined);
    }
  }

  const current = retry?.scope === scope ? retry : undefined;
  const retryState = current?.status ?? "idle";
  // Retry stays available offline, so each tap there reports its result
  const retrying = retryState === "fetching" && !offline;
  const notice: MobileV2ScanPolicyNotice | undefined = target === "unavailable" ? {
    status: retrying ? "retrying"
      : retryState === "failed" ? (offline ? "offline_retry_failed" : "retry_failed")
      : offline ? "offline"
      : query.isError ? "failed"
      : "pending",
    retrying,
    attempt: current?.attempt,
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
    retrying: copy.scanPolicyRetrying,
    retry_failed: copy.scanPolicyRetryFailed,
    offline_retry_failed: copy.scanPolicyOfflineRetryFailed,
  }[notice.status];
  const style = { fontFamily: MOBILE_V2_FONT_SANS, color: theme.muted, fontSize: MOBILE_V2_TYPE_SIZES.body };

  return (
    <FxCol gap={MOBILE_V2_SPACING.md}>
      {details === null ? null : <Text style={style}>{copy.scanPolicyUnavailable}</Text>}
      <StatusText
        style={style}
        politeness={notice.status === "failed" || notice.status === "retry_failed" ? "assertive" : "polite"}
        attempt={notice.attempt}
      >
        {details ?? copy.scanPolicyUnavailable}
      </StatusText>
      <FxButton theme={theme} variant="ghost" size="md" icon="refresh" onPress={notice.onRetry} disabled={notice.retrying}>
        {copy.scanPolicyRetry}
      </FxButton>
    </FxCol>
  );
}
