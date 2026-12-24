// Live status of the phone permissions the driver app uses, for the Permissions sheet.

import * as React from "react";
import { AppState, Linking, Platform } from "react-native";
import { Camera } from "expo-camera";
import * as Location from "expo-location";

import { logDebugFailure } from "./mobile-debug";
import { DEFAULT_MOBILE_PUSH_POLICY } from "./mobile-push-policy";
import { loadExpoNotificationsAdapter } from "./mobile-push-registration";
import type { MobileV2PermissionStatus } from "./mobile-v2-sheet-permissions";

export type MobileV2DevicePermissionId = "camera" | "location" | "notifications";

interface PermissionReply {
  readonly granted?: boolean;
  readonly status?: string;
  readonly canAskAgain?: boolean;
}

interface PermissionSource {
  readonly get: () => Promise<PermissionReply>;
  readonly request: () => Promise<PermissionReply>;
}

export type MobileV2DevicePermissions = Readonly<
  Partial<Record<MobileV2DevicePermissionId, MobileV2PermissionStatus>>
>;

const SOURCES: Readonly<Record<MobileV2DevicePermissionId, PermissionSource>> = {
  camera: {
    get: () => Camera.getCameraPermissionsAsync(),
    request: () => Camera.requestCameraPermissionsAsync(),
  },
  location: {
    get: () => Location.getForegroundPermissionsAsync(),
    request: () => Location.requestForegroundPermissionsAsync(),
  },
  notifications: {
    get: async () => (await loadExpoNotificationsAdapter()).getPermissions(),
    request: async () => {
      const notifications = await loadExpoNotificationsAdapter();
      // Android 13+ shows the prompt only once the app has a notification channel.
      if (Platform.OS === "android") {
        await notifications.ensureAndroidDefaultChannel(
          DEFAULT_MOBILE_PUSH_POLICY.defaultChannelId,
          DEFAULT_MOBILE_PUSH_POLICY.defaultChannelName,
        );
      }
      return notifications.requestPermissions();
    },
  },
};

/** The app sends no alerts to a web browser, so the web app does not ask for them. */
export function listMobileV2DevicePermissions(platform: string): ReadonlyArray<MobileV2DevicePermissionId> {
  return platform === "web" ? ["camera", "location"] : ["camera", "location", "notifications"];
}

/** "denied" means the system will not ask again, so only the phone settings can allow it. */
export function resolveMobileV2PermissionStatus(reply: PermissionReply | null): MobileV2PermissionStatus {
  if (reply === null) return "unknown";
  if (reply.granted === true || reply.status === "granted") return "granted";
  return reply.canAskAgain === false ? "denied" : "pending";
}

async function readStatus(read: () => Promise<PermissionReply>): Promise<MobileV2PermissionStatus> {
  try {
    return resolveMobileV2PermissionStatus(await read());
  } catch (error) {
    logDebugFailure("failed to read a device permission", error);
    return "unknown";
  }
}

async function openSystemSettings(): Promise<boolean> {
  // react-native-web has no openSettings.
  if (Platform.OS === "web" || typeof Linking.openSettings !== "function") return false;
  try {
    await Linking.openSettings();
    return true;
  } catch (error) {
    logDebugFailure("failed to open system settings", error);
    return false;
  }
}

export interface UseMobileV2DevicePermissionsOptions {
  /** The system settings could not be opened from here. */
  readonly onSettingsUnavailable: () => void;
  readonly onNotificationsAllowed?: () => void;
}

export function useMobileV2DevicePermissions(options: UseMobileV2DevicePermissionsOptions): {
  readonly statuses: MobileV2DevicePermissions;
  readonly request: (id: MobileV2DevicePermissionId) => Promise<void>;
} {
  const [statuses, setStatuses] = React.useState<MobileV2DevicePermissions>({});
  const mountedRef = React.useRef(true);
  const optionsRef = React.useRef(options);
  React.useEffect(() => {
    optionsRef.current = options;
  });

  const refresh = React.useCallback(async (): Promise<void> => {
    const ids = listMobileV2DevicePermissions(Platform.OS);
    const entries = await Promise.all(ids.map(async (id) => [id, await readStatus(SOURCES[id].get)] as const));
    if (mountedRef.current) setStatuses(Object.fromEntries(entries));
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    void refresh();
    // The driver may change a permission in the phone settings and come back.
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    return () => {
      mountedRef.current = false;
      subscription.remove();
    };
  }, [refresh]);

  const request = React.useCallback(async (id: MobileV2DevicePermissionId): Promise<void> => {
    const current = await readStatus(SOURCES[id].get);
    if (current === "denied") {
      if (!(await openSystemSettings())) optionsRef.current.onSettingsUnavailable();
    }
    const next = current === "pending" ? await readStatus(SOURCES[id].request) : current;
    if (!mountedRef.current) return;
    setStatuses((prev) => ({ ...prev, [id]: next }));
    if (id === "notifications" && current === "pending" && next === "granted") {
      optionsRef.current.onNotificationsAllowed?.();
    }
  }, []);

  return { statuses, request };
}
