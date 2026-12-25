import * as React from "react";
import { Platform } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { stableStringify } from "@masarx/mobile-core";

import {
  getBackgroundLocationTrackingState,
  stopBackgroundLocationTracking,
  syncBackgroundLocationTracking,
  type BackgroundTrackingSyncResult,
} from "./mobile-background-location";
import { logDebugFailure } from "./mobile-debug";
import {
  normalizeMobileLocationTrackingPolicy,
  type MobileLocationTrackingPolicy,
} from "./mobile-location-policy";
import { storeScopeFromPolicyContext } from "./mobile-policy-context";
import { resolvePolicyRow } from "./mobile-policy-row";

export type LocationTrackingPolicyClient = Parameters<typeof resolvePolicyRow>[0];

export const LOCATION_TRACKING_POLICY_RPC = "resolve_location_tracking_policy";
export const LOCATION_TRACKING_POLICY_STALE_TIME_MS = 5 * 60_000;

export const DEFAULT_BACKGROUND_TRACKING_RESULT: BackgroundTrackingSyncResult = {
  running: false,
  reason: "disabled_by_policy_or_device",
};

const EMPTY_POLICY_CONTEXT: Record<string, unknown> = {};

function readPolicyRowValue(row: unknown): unknown {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  return (row as Record<string, unknown>).value ?? null;
}

export function readLocationTrackingPolicyRow(
  client: LocationTrackingPolicyClient,
  policyContext: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return resolvePolicyRow(client, LOCATION_TRACKING_POLICY_RPC, policyContext, signal);
}

export function normalizeLocationTrackingPolicyRow(
  row: unknown,
  locale?: string,
): MobileLocationTrackingPolicy {
  return normalizeMobileLocationTrackingPolicy(readPolicyRowValue(row), locale);
}

export interface UseMobileBackgroundLocationTrackingParams {
  readonly client: LocationTrackingPolicyClient | null;
  readonly policyContext?: Record<string, unknown>;
  readonly deviceId: string | null;
  readonly enabled?: boolean;
  readonly hydrateInitialState?: boolean;
  readonly waitForPolicyResolution?: boolean;
  /** Display locale for the policy's default background notification title and body. */
  readonly locale?: string;
}

/**
 * Shared policy reader and background location tracking lifecycle reused by
 * both the older Location screen and the V2 native shell (#988).
 */
export function useMobileBackgroundLocationTracking(
  params: UseMobileBackgroundLocationTrackingParams,
) {
  const {
    client,
    deviceId,
    enabled = true,
    hydrateInitialState = false,
    waitForPolicyResolution = true,
    locale,
  } = params;
  const policyContext = params.policyContext ?? EMPTY_POLICY_CONTEXT;
  const policyContextKey = stableStringify(policyContext);
  const ownerScope = storeScopeFromPolicyContext(policyContext);
  const ownerUserId = ownerScope?.userId;
  const ownerOrganizationId = ownerScope?.organizationId;

  const [backgroundSyncing, setBackgroundSyncing] = React.useState(false);
  const backgroundPolicyGenerationRef = React.useRef(0);
  const hasSyncedRef = React.useRef(false);
  const [backgroundTracking, setBackgroundTracking] =
    React.useState<BackgroundTrackingSyncResult>(DEFAULT_BACKGROUND_TRACKING_RESULT);

  const queryEnabled = enabled && client !== null;
  const trackingPolicyQuery = useQuery({
    queryKey: ["policy", "location_tracking_policy", policyContextKey],
    queryFn: () => {
      if (client === null) return Promise.resolve(null);
      return readLocationTrackingPolicyRow(client, policyContext);
    },
    enabled: queryEnabled,
    staleTime: LOCATION_TRACKING_POLICY_STALE_TIME_MS,
  });

  const trackingPolicyRow = trackingPolicyQuery.data ?? null;
  const trackingPolicyLoaded = trackingPolicyQuery.isSuccess;
  const trackingPolicyUnavailable =
    trackingPolicyQuery.isError || (trackingPolicyLoaded && trackingPolicyRow == null);

  const locationPolicy = React.useMemo(
    () => normalizeLocationTrackingPolicyRow(trackingPolicyQuery.data, locale),
    [locale, trackingPolicyQuery.data],
  );
  const backgroundSyncPolicy = React.useMemo<MobileLocationTrackingPolicy>(
    () => ({
      enabled: locationPolicy.enabled,
      minIntervalSeconds: locationPolicy.minIntervalSeconds,
      maxAccuracyM: locationPolicy.maxAccuracyM,
      backgroundEnabled: locationPolicy.backgroundEnabled,
      requestBackgroundPermission: locationPolicy.requestBackgroundPermission,
      backgroundDistanceIntervalM: locationPolicy.backgroundDistanceIntervalM,
      backgroundTimeIntervalMs: locationPolicy.backgroundTimeIntervalMs,
      backgroundDeferredUpdatesIntervalMs: locationPolicy.backgroundDeferredUpdatesIntervalMs,
      backgroundShowsIndicator: locationPolicy.backgroundShowsIndicator,
      backgroundPausesUpdatesAutomatically: locationPolicy.backgroundPausesUpdatesAutomatically,
      backgroundNotificationTitle: locationPolicy.backgroundNotificationTitle,
      backgroundNotificationBody: locationPolicy.backgroundNotificationBody,
      foregroundAccuracy: locationPolicy.foregroundAccuracy,
      backgroundAccuracy: locationPolicy.backgroundAccuracy,
    }),
    [
      locationPolicy.backgroundAccuracy,
      locationPolicy.backgroundDeferredUpdatesIntervalMs,
      locationPolicy.backgroundDistanceIntervalM,
      locationPolicy.backgroundEnabled,
      locationPolicy.backgroundNotificationBody,
      locationPolicy.backgroundNotificationTitle,
      locationPolicy.backgroundPausesUpdatesAutomatically,
      locationPolicy.backgroundShowsIndicator,
      locationPolicy.backgroundTimeIntervalMs,
      locationPolicy.enabled,
      locationPolicy.foregroundAccuracy,
      locationPolicy.maxAccuracyM,
      locationPolicy.minIntervalSeconds,
      locationPolicy.requestBackgroundPermission,
    ],
  );

  const trackingEnabled = locationPolicy.enabled;
  const backgroundPolicyEnabled = trackingEnabled && locationPolicy.backgroundEnabled;
  const policyReady = !waitForPolicyResolution || !trackingPolicyQuery.isPending;

  React.useEffect(() => {
    let cancelled = false;
    backgroundPolicyGenerationRef.current += 1;

    if (Platform.OS === "web") {
      setBackgroundTracking(DEFAULT_BACKGROUND_TRACKING_RESULT);
      setBackgroundSyncing(false);
      return () => {
        cancelled = true;
        backgroundPolicyGenerationRef.current += 1;
      };
    }

    if (!queryEnabled) {
      if (hasSyncedRef.current && typeof stopBackgroundLocationTracking === "function") {
        hasSyncedRef.current = false;
        setBackgroundSyncing(true);
        void Promise.resolve(stopBackgroundLocationTracking())
          .catch((error) => {
            logDebugFailure("failed to stop background location tracking", error, "fieldops:background-location");
          })
          .finally(() => {
            if (!cancelled) {
              setBackgroundTracking(DEFAULT_BACKGROUND_TRACKING_RESULT);
              setBackgroundSyncing(false);
            }
          });
      } else {
        hasSyncedRef.current = false;
        setBackgroundTracking(DEFAULT_BACKGROUND_TRACKING_RESULT);
        setBackgroundSyncing(false);
      }
      return () => {
        cancelled = true;
        backgroundPolicyGenerationRef.current += 1;
      };
    }

    if (!policyReady) {
      return () => {
        cancelled = true;
        backgroundPolicyGenerationRef.current += 1;
      };
    }

    if (typeof syncBackgroundLocationTracking !== "function") {
      setBackgroundTracking(DEFAULT_BACKGROUND_TRACKING_RESULT);
      setBackgroundSyncing(false);
      return () => {
        cancelled = true;
        backgroundPolicyGenerationRef.current += 1;
      };
    }

    const syncBackground = async () => {
      hasSyncedRef.current = true;
      setBackgroundSyncing(true);
      try {
        const next = await syncBackgroundLocationTracking({
          deviceId,
          policy: backgroundSyncPolicy,
          owner: ownerUserId && ownerOrganizationId ? { userId: ownerUserId, organizationId: ownerOrganizationId } : null,
        });
        if (!cancelled) setBackgroundTracking(next);
      } catch (error) {
        logDebugFailure("failed to sync background location tracking", error, "fieldops:background-location");
        if (!cancelled) {
          setBackgroundTracking(DEFAULT_BACKGROUND_TRACKING_RESULT);
        }
      } finally {
        if (!cancelled) setBackgroundSyncing(false);
      }
    };

    void syncBackground();
    return () => {
      cancelled = true;
      backgroundPolicyGenerationRef.current += 1;
    };
  }, [backgroundSyncPolicy, deviceId, ownerOrganizationId, ownerUserId, policyReady, queryEnabled]);

  React.useEffect(() => {
    if (!hydrateInitialState) return;
    let cancelled = false;
    if (Platform.OS === "web") {
      setBackgroundTracking((prev) => ({
        ...prev,
        running: false,
        reason: "disabled_by_policy_or_device",
      }));
      return () => {
        cancelled = true;
      };
    }
    if (typeof getBackgroundLocationTrackingState !== "function") return;
    getBackgroundLocationTrackingState()
      .then((current) => {
        if (cancelled) return;
        setBackgroundTracking((prev) => ({
          running: current.running,
          reason: current.running ? prev.reason : "disabled_by_policy_or_device",
        }));
      })
      .catch((error) => {
        logDebugFailure("failed to read background tracking state", error);
      });
    return () => {
      cancelled = true;
    };
  }, [hydrateInitialState]);

  return {
    trackingPolicyQuery,
    trackingPolicyRow,
    trackingPolicyLoaded,
    trackingPolicyUnavailable,
    locationPolicy,
    trackingEnabled,
    backgroundPolicyEnabled,
    backgroundTracking,
    setBackgroundTracking,
    backgroundSyncing,
    setBackgroundSyncing,
    backgroundPolicyGenerationRef,
  };
}

/**
 * Stops background location updates whenever an initialized native session ends.
 * Reused at the app shell boundary for both older screens and FieldOps V2 (#988).
 */
export function useStopBackgroundLocationOnSessionLoss(params: {
  readonly ready: boolean;
  readonly hasSession: boolean;
}): void {
  React.useEffect(() => {
    if (!params.ready) return;
    if (params.hasSession) return;
    if (Platform.OS === "web") return;
    if (typeof stopBackgroundLocationTracking !== "function") return;

    void Promise.resolve(stopBackgroundLocationTracking()).catch((error) => {
      logDebugFailure("failed to stop background location tracking after session loss", error);
    });
  }, [params.ready, params.hasSession]);
}
