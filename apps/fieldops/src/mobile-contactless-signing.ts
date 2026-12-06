import * as React from "react";
import { Platform, Share } from "react-native";
import { useMutation, useQuery, type UseMutationResult } from "@tanstack/react-query";
import type { FieldOpsStrings } from "./i18n";

/**
 * Shared contactless customer signing contract used by both the FieldOps V2
 * proof wizard and the older composer shell (#985).
 *
 * Server contracts (migrations 20261128003430 + 20261128003431):
 * - api.contactless_pod_link_available_v1(p_task_id uuid) -> boolean
 * - api.mint_contactless_pod_token_v1(p_task_id uuid) -> text | null (15m TTL)
 * - api.pending_customer_sign_events_v1(p_driver_id uuid) -> { task_id, signed_at }[]
 *
 * Never log or pass raw signing URLs/tokens to telemetry or error surfaces.
 */

export const CONTACTLESS_SIGNING_LINK_TTL_MS = 14 * 60_000;
export const CONTACTLESS_SIGNING_POLL_INTERVAL_MS = 8_000;

const HTTPS_SIGNING_URL_PATTERN = /^https:\/\/\S+$/i;
const OPEN_SIGNING_TASK_STATUSES = new Set(["in_progress", "assigned"]);

export interface ContactlessSigningRpcResult {
  readonly data: unknown;
  readonly error: unknown;
}

export interface ContactlessSigningRpcInvoker {
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<ContactlessSigningRpcResult>;
}

export interface ContactlessSigningRpcClient extends ContactlessSigningRpcInvoker {
  schema?(schema: "api"): ContactlessSigningRpcInvoker;
}

export interface ContactlessSigningScopeInput {
  readonly online: boolean;
  readonly drivingModeLocked: boolean;
  readonly active: boolean;
  readonly userId: string | null | undefined;
  readonly tenantId: string | null | undefined;
  readonly taskId: string | null | undefined;
}

export interface ContactlessSigningLink {
  readonly scope: string;
  readonly url: string;
  readonly expiresAt: number;
}

export type ContactlessSigningLinkOutcome =
  | { readonly ok: true; readonly link: ContactlessSigningLink; readonly reused: boolean }
  | { readonly ok: false; readonly reason: "unavailable" | "open_failed" };

export type ContactlessSigningErrorStrings = Pick<
  FieldOpsStrings["customerSigning"],
  "unavailable" | "openFailed"
>;

export interface ContactlessSigningOpenInput {
  readonly taskId: string;
  readonly share: boolean;
}

export interface UseContactlessSigningLinkControllerOptions {
  readonly client: ContactlessSigningRpcClient | null;
  readonly signingScope: string | null;
  readonly strings: ContactlessSigningErrorStrings;
  readonly captureEpochRef?: React.RefObject<number>;
  readonly onError?: (message: string) => void;
  readonly shareUrl?: (url: string) => Promise<void>;
  readonly now?: () => number;
}

export interface ContactlessSigningLinkController {
  readonly signingLink: ContactlessSigningLink | null;
  readonly error: string | null;
  readonly clearError: () => void;
  readonly openContactlessSigning: UseMutationResult<void, Error, ContactlessSigningOpenInput>;
}

export interface UseContactlessSigningOptions {
  readonly client: ContactlessSigningRpcClient | null;
  readonly online: boolean;
  readonly drivingModeLocked: boolean;
  readonly active: boolean;
  readonly userId: string | null | undefined;
  readonly tenantId: string | null | undefined;
  readonly taskId: string | null | undefined;
  readonly strings: ContactlessSigningErrorStrings;
  readonly shareUrl?: (url: string) => Promise<void>;
  readonly now?: () => number;
}

export interface ContactlessSigningViewState {
  readonly available: boolean;
  readonly signingUrl: string | null;
  readonly received: boolean;
  readonly pending: boolean;
  readonly error: string | null;
  readonly onShowQr: () => void;
  readonly onShareLink: () => void;
}

function resolveApiClient(client: ContactlessSigningRpcClient): ContactlessSigningRpcInvoker {
  return typeof client.schema === "function" ? client.schema("api") : client;
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function buildContactlessSigningScope(input: ContactlessSigningScopeInput): string | null {
  if (!input.online || input.drivingModeLocked || !input.active) return null;
  const userId = input.userId?.trim() ?? "";
  const tenantId = input.tenantId?.trim() ?? "";
  const taskId = input.taskId?.trim() ?? "";
  if (userId === "" || tenantId === "" || taskId === "") return null;
  return JSON.stringify([userId, tenantId, taskId]);
}

export function isValidContactlessSigningUrl(value: unknown): value is string {
  return typeof value === "string" && HTTPS_SIGNING_URL_PATTERN.test(value.trim());
}

export function isContactlessSigningLinkActive(
  link: ContactlessSigningLink | null | undefined,
  scope: string | null,
  nowMs: number = Date.now(),
): link is ContactlessSigningLink {
  return (
    link !== null &&
    link !== undefined &&
    scope !== null &&
    link.scope === scope &&
    link.expiresAt > nowMs &&
    isValidContactlessSigningUrl(link.url)
  );
}

/**
 * Selects the open delivery task UUID (`public.tasks.id`) for a route stop
 * from a `ui_list_resource_v1("tasks", ...)` response.
 */
export function selectContactlessSigningTaskId(
  raw: unknown,
  routeStopId: string,
  userId: string,
): string | null {
  const record = asObjectRecord(raw);
  const items = Array.isArray(raw)
    ? raw
    : record !== null && Array.isArray(record.items)
      ? record.items
      : [];
  let assignedFallback: string | null = null;
  for (const entry of items) {
    const row = asObjectRecord(entry);
    if (row === null) continue;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (id === "") continue;
    if (typeof row.resource_type === "string" && row.resource_type !== "route_stop") continue;
    if (typeof row.resource_id === "string" && row.resource_id !== routeStopId) continue;
    if (typeof row.assigned_to === "string" && row.assigned_to !== userId) continue;
    const stopKind = typeof row.stop_kind === "string" ? row.stop_kind.trim().toLowerCase() : null;
    if (stopKind !== null && stopKind !== "" && stopKind !== "delivery") continue;
    const status = typeof row.status === "string" ? row.status.trim().toLowerCase() : "";
    if (!OPEN_SIGNING_TASK_STATUSES.has(status)) continue;
    if (status === "in_progress") return id;
    if (assignedFallback === null) assignedFallback = id;
  }
  return assignedFallback;
}

export async function resolveContactlessSigningTaskId(
  client: ContactlessSigningRpcClient,
  routeStopId: string,
  userId: string,
): Promise<string | null> {
  try {
    const { data, error } = await resolveApiClient(client).rpc("ui_list_resource_v1", {
      p_resource: "tasks",
      p_filters: {
        resource_type: "route_stop",
        resource_id: routeStopId,
        assigned_to: userId,
      },
      p_limit: 10,
      p_offset: 0,
      p_sort: null,
    });
    if (error) return null;
    return selectContactlessSigningTaskId(data, routeStopId, userId);
  } catch {
    return null;
  }
}

export async function fetchContactlessSigningAvailable(
  client: ContactlessSigningRpcClient,
  taskId: string,
): Promise<boolean> {
  try {
    const { data, error } = await resolveApiClient(client).rpc("contactless_pod_link_available_v1", {
      p_task_id: taskId,
    });
    return !error && data === true;
  } catch {
    return false;
  }
}

export function hasContactlessSigningResult(data: unknown, taskId: string): boolean {
  if (!Array.isArray(data)) return false;
  return data.some((event) => {
    const row = asObjectRecord(event);
    return row !== null && row.task_id === taskId;
  });
}

export async function fetchContactlessSigningResult(
  client: ContactlessSigningRpcClient,
  userId: string,
  taskId: string,
): Promise<boolean> {
  try {
    const { data, error } = await resolveApiClient(client).rpc("pending_customer_sign_events_v1", {
      p_driver_id: userId,
    });
    return !error && hasContactlessSigningResult(data, taskId);
  } catch {
    return false;
  }
}

export async function requestContactlessSigningLink(input: {
  readonly client: ContactlessSigningRpcClient;
  readonly taskId: string;
  readonly scope: string;
  readonly currentLink: ContactlessSigningLink | null;
  readonly now?: () => number;
}): Promise<ContactlessSigningLinkOutcome> {
  const now = input.now ?? Date.now;
  const currentTime = now();
  if (isContactlessSigningLinkActive(input.currentLink, input.scope, currentTime)) {
    return { ok: true, link: input.currentLink, reused: true };
  }
  try {
    const expiresAt = currentTime + CONTACTLESS_SIGNING_LINK_TTL_MS;
    const { data, error } = await resolveApiClient(input.client).rpc("mint_contactless_pod_token_v1", {
      p_task_id: input.taskId,
    });
    if (error || !isValidContactlessSigningUrl(data)) {
      return { ok: false, reason: "unavailable" };
    }
    return {
      ok: true,
      link: { scope: input.scope, url: data.trim(), expiresAt },
      reused: false,
    };
  } catch {
    return { ok: false, reason: "open_failed" };
  }
}

/**
 * Shares a minted contactless signing URL without copying the bearer token to
 * the clipboard on cancel or failure and without logging the URL.
 */
export async function shareContactlessSigningUrl(url: string): Promise<void> {
  if (!isValidContactlessSigningUrl(url)) {
    throw new Error("invalid_signing_url");
  }
  const trimmed = url.trim();
  if (Platform.OS === "web") {
    const nav =
      typeof navigator !== "undefined"
        ? (navigator as unknown as {
            share?: (data: { url?: string; text?: string }) => Promise<void>;
          })
        : undefined;
    if (typeof nav?.share === "function") {
      try {
        await nav.share({ url: trimmed });
        return;
      } catch (err) {
        if ((err as { name?: string } | null)?.name === "AbortError") {
          return;
        }
        throw err;
      }
    }
  }
  if (Share === undefined || typeof Share.share !== "function") {
    throw new Error("share_unavailable");
  }
  await Share.share({ message: trimmed });
}

export function useContactlessSigningLinkController(
  options: UseContactlessSigningLinkControllerOptions,
): ContactlessSigningLinkController {
  const nowRef = React.useRef(options.now ?? Date.now);
  nowRef.current = options.now ?? Date.now;
  const signingScope = options.signingScope;
  const signingScopeRef = React.useRef(signingScope);
  React.useLayoutEffect(() => {
    signingScopeRef.current = signingScope;
  }, [signingScope]);
  const signingInFlight = React.useRef(false);
  const [issuedSigningLink, setIssuedSigningLink] = React.useState<ContactlessSigningLink | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const signingLink = isContactlessSigningLinkActive(issuedSigningLink, signingScope, nowRef.current())
    ? issuedSigningLink
    : null;

  React.useEffect(() => {
    setIssuedSigningLink(null);
    setError(null);
  }, [signingScope]);

  React.useEffect(() => {
    if (!signingLink) return;
    const delay = Math.max(0, signingLink.expiresAt - nowRef.current());
    const timer = setTimeout(() => setIssuedSigningLink(null), delay);
    return () => clearTimeout(timer);
  }, [signingLink]);

  const clearError = React.useCallback(() => {
    setError(null);
  }, []);

  const openContactlessSigning = useMutation<void, Error, ContactlessSigningOpenInput>({
    mutationFn: async ({ taskId, share }) => {
      if (
        options.client === null ||
        !signingScope ||
        signingScope !== signingScopeRef.current ||
        signingInFlight.current
      ) {
        return;
      }
      signingInFlight.current = true;
      setError(null);
      const epoch = options.captureEpochRef?.current;
      try {
        const outcome = await requestContactlessSigningLink({
          client: options.client,
          taskId,
          scope: signingScope,
          currentLink: signingLink,
          now: () => nowRef.current(),
        });
        if (
          (options.captureEpochRef !== undefined && epoch !== options.captureEpochRef.current) ||
          signingScope !== signingScopeRef.current
        ) {
          return;
        }
        if (!outcome.ok) {
          const message =
            outcome.reason === "unavailable"
              ? options.strings.unavailable
              : options.strings.openFailed;
          setError(message);
          options.onError?.(message);
          return;
        }
        if (!outcome.reused) {
          setIssuedSigningLink(outcome.link);
        }
        if (share) {
          const shareFn = options.shareUrl ?? shareContactlessSigningUrl;
          await shareFn(outcome.link.url);
        }
      } catch {
        if (
          (options.captureEpochRef === undefined || epoch === options.captureEpochRef.current) &&
          signingScope === signingScopeRef.current
        ) {
          setError(options.strings.openFailed);
          options.onError?.(options.strings.openFailed);
        }
      } finally {
        signingInFlight.current = false;
      }
    },
  });

  return {
    signingLink,
    error,
    clearError,
    openContactlessSigning,
  };
}

export function useContactlessSigning(
  options: UseContactlessSigningOptions,
): ContactlessSigningViewState {
  const userId = options.userId?.trim() || null;
  const tenantId = options.tenantId?.trim() || null;
  const taskId = options.taskId?.trim() || null;
  const signingScope = buildContactlessSigningScope({
    online: options.online,
    drivingModeLocked: options.drivingModeLocked,
    active: options.active && options.client !== null,
    userId,
    tenantId,
    taskId,
  });

  const availableQuery = useQuery({
    queryKey: ["contactless-signing", tenantId, userId, taskId],
    enabled: Boolean(signingScope) && options.client !== null && taskId !== null,
    retry: false,
    queryFn: async () => {
      if (options.client === null || taskId === null) return false;
      return fetchContactlessSigningAvailable(options.client, taskId);
    },
  });

  const available = Boolean(signingScope) && availableQuery.data === true;

  const resultQuery = useQuery({
    queryKey: ["contactless-signing-result", tenantId, userId, taskId],
    enabled: available && options.client !== null && userId !== null && taskId !== null,
    retry: false,
    refetchInterval: (query) =>
      query.state.data === true ? false : CONTACTLESS_SIGNING_POLL_INTERVAL_MS,
    queryFn: async () => {
      if (options.client === null || userId === null || taskId === null) return false;
      return fetchContactlessSigningResult(options.client, userId, taskId);
    },
  });

  const received = available && resultQuery.data === true;

  const controller = useContactlessSigningLinkController({
    client: options.client,
    signingScope: available && !received ? signingScope : null,
    strings: options.strings,
    shareUrl: options.shareUrl,
    now: options.now,
  });

  const { mutate } = controller.openContactlessSigning;
  const onShowQr = React.useCallback(() => {
    if (!available || received || taskId === null) return;
    mutate({ taskId, share: false });
  }, [available, mutate, received, taskId]);

  const onShareLink = React.useCallback(() => {
    if (!available || received || taskId === null) return;
    mutate({ taskId, share: true });
  }, [available, mutate, received, taskId]);

  return React.useMemo(
    () => ({
      available,
      signingUrl: available && !received ? controller.signingLink?.url ?? null : null,
      received,
      pending: available && !received && controller.openContactlessSigning.isPending,
      error: available && !received ? controller.error : null,
      onShowQr,
      onShareLink,
    }),
    [
      available,
      controller.error,
      controller.openContactlessSigning.isPending,
      controller.signingLink?.url,
      onShareLink,
      onShowQr,
      received,
    ],
  );
}
