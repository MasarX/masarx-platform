// Shared policy-driven push notification registration lifecycle for FieldOps (#987).
// Reused by both the older shell (App.tsx) and the V2 shell (mobile-v2-preview-screen.tsx).

import * as React from "react";

import {
  getExpoPushTokenData,
  normalizePushToken,
  resolveExpoProjectIdFromConstants,
  type MobilePushPolicy,
} from "./mobile-push-policy";

export interface MobilePushPermissionResult {
  readonly granted?: boolean;
  readonly status?: string;
}

export interface MobilePushTokenSubscription {
  readonly remove: () => void;
}

export interface MobilePushNotificationsAdapter {
  readonly ensureAndroidDefaultChannel: (channelId: string, channelName: string) => Promise<void>;
  readonly getPermissions: () => Promise<MobilePushPermissionResult>;
  readonly requestPermissions: () => Promise<MobilePushPermissionResult>;
  readonly getExpoPushToken: (projectId: string, devicePushToken?: unknown) => Promise<string | null>;
  readonly subscribePushTokenUpdates?: (
    listener: (devicePushToken: unknown) => void,
  ) => MobilePushTokenSubscription;
}

export type MobilePushTokenAcquisitionStatus =
  | "ineligible"
  | "permission_denied"
  | "missing_project_id"
  | "empty_token"
  | "acquired";

export interface MobilePushTokenAcquisitionResult {
  readonly status: MobilePushTokenAcquisitionStatus;
  readonly token: string | null;
  readonly permissionGranted: boolean;
  readonly projectId: string | null;
}

export function isMobilePushDeviceEligible(input: {
  readonly platform: string;
  readonly isDevice: boolean;
}): boolean {
  return input.platform !== "web" && input.isDevice === true;
}

export function canAcquireMobilePushToken(input: {
  readonly enabledSession: boolean;
  readonly online: boolean;
  readonly policy: MobilePushPolicy;
  readonly platform: string;
  readonly isDevice: boolean;
}): boolean {
  if (!input.enabledSession) return false;
  if (!input.online) return false;
  if (!input.policy.enabled) return false;
  if (!input.policy.registerOnStartup) return false;
  if (input.policy.provider !== "expo") return false;
  return isMobilePushDeviceEligible({ platform: input.platform, isDevice: input.isDevice });
}

export function isMobilePushPermissionGranted(
  permissions: MobilePushPermissionResult | null | undefined,
): boolean {
  return permissions?.granted === true || permissions?.status === "granted";
}

export async function loadExpoNotificationsAdapter(): Promise<MobilePushNotificationsAdapter> {
  const Notifications = await import("expo-notifications");
  type ExpoTokenOptions = NonNullable<Parameters<typeof Notifications.getExpoPushTokenAsync>[0]>;
  return {
    ensureAndroidDefaultChannel: async (channelId: string, channelName: string) => {
      await Notifications.setNotificationChannelAsync(channelId, {
        name: channelName,
        importance: Notifications.AndroidImportance.DEFAULT,
      });
    },
    getPermissions: () => Notifications.getPermissionsAsync(),
    requestPermissions: () => Notifications.requestPermissionsAsync(),
    getExpoPushToken: async (projectId: string, devicePushToken?: unknown) => {
      const options: ExpoTokenOptions =
        devicePushToken !== undefined && devicePushToken !== null && typeof devicePushToken === "object"
          ? { projectId, devicePushToken: devicePushToken as ExpoTokenOptions["devicePushToken"] }
          : { projectId };
      const tokenResult = await Notifications.getExpoPushTokenAsync(options);
      return getExpoPushTokenData(tokenResult);
    },
    subscribePushTokenUpdates:
      typeof Notifications.addPushTokenListener === "function"
        ? (listener) => Notifications.addPushTokenListener((nextToken) => listener(nextToken))
        : undefined,
  };
}

export async function acquireMobilePushToken(input: {
  readonly notifications: MobilePushNotificationsAdapter;
  readonly policy: MobilePushPolicy;
  readonly platform: string;
  readonly projectId: string | null;
}): Promise<MobilePushTokenAcquisitionResult> {
  // Android 13+ requires at least one notification channel before requesting permissions.
  if (input.platform === "android") {
    await input.notifications.ensureAndroidDefaultChannel(
      input.policy.defaultChannelId,
      input.policy.defaultChannelName,
    );
  }

  let permissions = await input.notifications.getPermissions();
  const hadPermission = isMobilePushPermissionGranted(permissions);
  if (!hadPermission && input.policy.requestPermission) {
    permissions = await input.notifications.requestPermissions();
  }

  const granted = isMobilePushPermissionGranted(permissions);
  if (!granted) {
    return {
      status: "permission_denied",
      token: null,
      permissionGranted: false,
      projectId: input.projectId,
    };
  }

  if (!input.projectId) {
    return {
      status: "missing_project_id",
      token: null,
      permissionGranted: true,
      projectId: null,
    };
  }

  const token = normalizePushToken(await input.notifications.getExpoPushToken(input.projectId));
  return {
    status: token !== null ? "acquired" : "empty_token",
    token,
    permissionGranted: true,
    projectId: input.projectId,
  };
}

export async function refreshMobilePushToken(input: {
  readonly notifications: MobilePushNotificationsAdapter;
  readonly projectId: string;
  readonly devicePushToken?: unknown;
}): Promise<string | null> {
  const permissions = await input.notifications.getPermissions();
  if (!isMobilePushPermissionGranted(permissions)) {
    return null;
  }
  return normalizePushToken(
    await input.notifications.getExpoPushToken(input.projectId, input.devicePushToken),
  );
}

export function shouldSyncMobilePushToken(input: {
  readonly ready: boolean;
  readonly online: boolean;
  readonly deviceId: string | null;
  readonly pushToken: string | null;
  readonly syncedPushToken: string | null;
  readonly failedPushToken?: string | null;
  readonly isPending: boolean;
}): boolean {
  if (!input.ready) return false;
  if (!input.online) return false;
  if (!input.deviceId) return false;
  if (!input.pushToken) return false;
  if (input.isPending) return false;
  if (input.syncedPushToken === input.pushToken) return false;
  if (input.failedPushToken !== undefined && input.failedPushToken === input.pushToken) return false;
  return true;
}

export function buildMobilePushTokenSyncedEvent(input: {
  readonly platform: string;
  readonly deviceId: string;
  readonly provider: string;
  readonly reason: string;
  readonly capturedAt?: string;
}): Record<string, unknown> {
  return {
    event_type: "mobile_push_token_synced",
    captured_at: input.capturedAt ?? new Date().toISOString(),
    metadata: {
      app: "fieldops",
      platform: input.platform,
      device_id: input.deviceId,
      provider: input.provider,
      reason: input.reason,
    },
  };
}

export interface MobilePushTokenLifecycleOptions {
  readonly enabledSession: boolean;
  readonly online: boolean;
  readonly policy: MobilePushPolicy;
  readonly platform: string;
  readonly isDevice: boolean;
  readonly constants: unknown;
  /** Change it to ask for a token again, for example once the driver allows notifications. */
  readonly retryKey?: number;
  readonly loadNotifications?: () => Promise<MobilePushNotificationsAdapter>;
  readonly onError?: (context: string, error: unknown) => void;
}

export function useMobilePushTokenLifecycle(
  options: MobilePushTokenLifecycleOptions,
): string | null {
  const [expoPushToken, setExpoPushToken] = React.useState<string | null>(null);
  const projectId = resolveExpoProjectIdFromConstants(options.constants);
  const loadNotificationsRef = React.useRef(options.loadNotifications ?? loadExpoNotificationsAdapter);
  loadNotificationsRef.current = options.loadNotifications ?? loadExpoNotificationsAdapter;
  const onErrorRef = React.useRef(options.onError);
  onErrorRef.current = options.onError;

  const {
    enabledSession,
    online,
    platform,
    isDevice,
    policy: {
      enabled,
      registerOnStartup,
      requestPermission,
      emitLogEvents,
      provider,
      defaultChannelId,
      defaultChannelName,
    },
  } = options;

  React.useEffect(() => {
    let cancelled = false;
    let subscription: MobilePushTokenSubscription | null = null;

    if (!enabledSession) {
      setExpoPushToken(null);
      return;
    }
    if (!online) {
      return;
    }
    if (!enabled) {
      setExpoPushToken(null);
      return;
    }

    const policy: MobilePushPolicy = {
      enabled,
      registerOnStartup,
      requestPermission,
      emitLogEvents,
      provider,
      defaultChannelId,
      defaultChannelName,
    };

    if (!canAcquireMobilePushToken({ enabledSession, online, policy, platform, isDevice })) {
      return;
    }

    const run = async () => {
      const notifications = await loadNotificationsRef.current();
      if (cancelled) return;

      const result = await acquireMobilePushToken({
        notifications,
        policy,
        platform,
        projectId,
      });
      if (cancelled) return;

      if (result.status === "permission_denied") {
        setExpoPushToken(null);
        return;
      }
      if (result.status === "missing_project_id") {
        return;
      }

      setExpoPushToken(result.token);

      if (projectId !== null && notifications.subscribePushTokenUpdates) {
        const nextSubscription = notifications.subscribePushTokenUpdates((nextDevicePushToken) => {
          if (cancelled) return;
          void refreshMobilePushToken({
            notifications,
            projectId,
            devicePushToken: nextDevicePushToken,
          })
            .then((refreshed) => {
              if (!cancelled) setExpoPushToken(refreshed);
            })
            .catch((error: unknown) => {
              if (!cancelled) onErrorRef.current?.("failed to fetch expo push token", error);
            });
        });
        if (cancelled) {
          nextSubscription.remove();
          return;
        }
        subscription = nextSubscription;
      }
    };

    run().catch((error: unknown) => {
      if (cancelled) return;
      onErrorRef.current?.("failed to fetch expo push token", error);
    });

    return () => {
      cancelled = true;
      subscription?.remove();
      subscription = null;
    };
  }, [
    defaultChannelId,
    defaultChannelName,
    emitLogEvents,
    enabled,
    enabledSession,
    isDevice,
    online,
    platform,
    projectId,
    provider,
    registerOnStartup,
    requestPermission,
    options.retryKey,
  ]);

  return expoPushToken;
}
