// The driving lock: reads the phone's own speed and the tenant's driver_safety_policy.

import * as React from "react";
import { AppState } from "react-native";
import * as Location from "expo-location";

import { logDebugFailure } from "./mobile-debug";
import { computeDrivingSafetyState, speedMpsToKph } from "./mobile-shell-driving-safety";
import {
  DEFAULT_MOBILE_DRIVER_SAFETY_POLICY,
  normalizeMobileDriverSafetyPolicy,
  type MobileDriverSafetyPolicy,
} from "./mobile-shell-policy";
import type { MobileV2DrivingLockNextStop } from "./mobile-v2-driving-lock-screen";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { useFieldopsPolicy, useMobileV2Rpc, type MobileV2Role, type MobileV2RouteEnvelope } from "./mobile-v2-rpc-hooks";

/** A speed older than this no longer holds the lock. */
const SPEED_STALE_MS = 20_000;
/** A worse position fix gives false speeds indoors. */
const SPEED_MAX_ACCURACY_M = 100;

// The policy could not be read: keep the driver safe while the vehicle moves.
const UNREAD_POLICY: MobileDriverSafetyPolicy = { ...DEFAULT_MOBILE_DRIVER_SAFETY_POLICY, enabled: true };

function readPreviewSpeed(): number {
  if (typeof window === "undefined" || typeof window.location === "undefined") return 0;
  const speed = Number(new URL(window.location.href).searchParams.get("speed") ?? 0);
  return Number.isFinite(speed) && speed > 0 ? speed : 0;
}

/**
 * Speed in kph while it is at or above the threshold, else 0. Values below the
 * threshold are not reported, so ordinary movement does not redraw the shell.
 */
function useVehicleSpeedKph(enabled: boolean, thresholdKph: number): number {
  const [speedKph, setSpeedKph] = React.useState(0);
  React.useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let starting = false;
    let subscription: Location.LocationSubscription | null = null;
    let staleTimer: ReturnType<typeof setTimeout> | undefined;

    const start = async (): Promise<void> => {
      if (stopped || starting || subscription !== null) return;
      starting = true;
      try {
        // The Permissions sheet asks for location. The lock never opens its own prompt.
        const permission = await Location.getForegroundPermissionsAsync();
        if (stopped || permission.status !== "granted") return;
        const next = await Location.watchPositionAsync(
          { accuracy: Location.Accuracy.High, timeInterval: 2_000, distanceInterval: 0 },
          ({ coords }) => {
            if (stopped || (coords.accuracy ?? 0) > SPEED_MAX_ACCURACY_M) return;
            const kph = Math.round(speedMpsToKph(coords.speed));
            setSpeedKph(kph >= thresholdKph ? kph : 0);
            clearTimeout(staleTimer);
            staleTimer = setTimeout(() => setSpeedKph(0), SPEED_STALE_MS);
          },
        );
        if (stopped) next.remove();
        else subscription = next;
      } catch (error) {
        logDebugFailure("failed to watch the vehicle speed", error);
      } finally {
        starting = false;
      }
    };

    void start();
    // The driver may allow location later, in the app or in the phone settings.
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") void start();
    });
    return () => {
      stopped = true;
      clearTimeout(staleTimer);
      appState.remove();
      subscription?.remove();
      setSpeedKph(0);
    };
  }, [enabled, thresholdKph]);
  return speedKph;
}

export interface MobileV2DrivingLock {
  readonly locked: boolean;
  readonly speedKph: number;
  readonly thresholdKph: number;
  /** Opens the shell until the vehicle next slows below the threshold. */
  readonly bypass: () => void;
}

export function useMobileV2DrivingLock(activeRole: MobileV2Role): MobileV2DrivingLock {
  const isShowcase = useMobileV2Rpc().supabase === null;
  const drives = activeRole === "driver" || activeRole === "rider";
  const policyQuery = useFieldopsPolicy({
    category: "driver_safety_policy",
    parse: normalizeMobileDriverSafetyPolicy,
    fallback: UNREAD_POLICY,
    requireResolved: true,
    query: { enabled: drives },
  });
  const policy = policyQuery.data ?? (policyQuery.isError ? UNREAD_POLICY : DEFAULT_MOBILE_DRIVER_SAFETY_POLICY);
  // Zero would lock a parked vehicle.
  const thresholdKph = Math.max(1, policy.lockThresholdKph);
  const watching = !isShowcase && drives && policy.enabled && policy.lockWhenMoving;
  const [previewSpeedKph] = React.useState(() => (isShowcase ? readPreviewSpeed() : 0));
  const liveSpeedKph = useVehicleSpeedKph(watching, thresholdKph);
  const speedKph = isShowcase ? previewSpeedKph : liveSpeedKph;
  const [bypassed, setBypassed] = React.useState(false);
  const { locked } = computeDrivingSafetyState({ policy: { ...policy, lockThresholdKph: thresholdKph }, speedKph });
  React.useEffect(() => {
    if (!locked) setBypassed(false);
  }, [locked]);
  const bypass = React.useCallback(() => setBypassed(true), []);
  return { locked: drives && locked && !bypassed, speedKph, thresholdKph, bypass };
}

/** The driver's real next stop, or null when the route has no open stop. */
export function resolveMobileV2DrivingLockNextStop(
  route: MobileV2RouteEnvelope | undefined,
  locale: string,
): MobileV2DrivingLockNextStop | null {
  const stop = route?.today.activeStop ?? null;
  if (stop === null) return null;
  return {
    tracking: formatMobileV2Number(stop.seq, locale),
    addressLine1: stop.address.trim() !== "" ? stop.address : stop.customer,
    arrival: stop.sla === "—" ? "" : stop.sla,
  };
}
