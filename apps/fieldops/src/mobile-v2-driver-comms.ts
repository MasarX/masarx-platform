// Driver breaks, the dispatch inbox and messages to dispatch: the server
// contracts (20261225080000 and 20261225080500 migrations) and their hooks.

import * as React from "react";
import { AppState } from "react-native";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";

import { MOBILE_V2_ICONS, type MobileV2IconName } from "./mobile-v2-icon-specs";
import {
  callRpcOrEnqueue,
  fieldopsSurfaceQuery,
  isRetryableRpcError,
  isRevokedSessionRpcError,
  mobileV2MalformedPayload,
  newIdempotencyKey,
  parseWriteEnvelope,
  useFieldopsPolicy,
  useMobileV2Rpc,
  type MobileV2RpcContext,
} from "./mobile-v2-rpc-hooks";
import { normalizeMobileCommunicationPolicy, type MobileCommunicationContact } from "./mobile-shell-policy";

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ---------------------------------------------------------------------------
// Breaks
// ---------------------------------------------------------------------------

export interface MobileV2BreakState {
  readonly enabled: boolean;
  readonly durationOptionsMin: ReadonlyArray<number>;
  readonly defaultDurationMin: number;
  readonly mandatoryAfterMin: number;
  readonly dueAtMs: number;
  /** Server clock minus phone clock, so a wrong phone clock cannot skew the timer. */
  readonly clockOffsetMs: number;
  readonly running: { readonly startedAtMs: number; readonly durationMin: number } | null;
}

export function parseMobileV2BreakState(raw: unknown, receivedAtMs: number): MobileV2BreakState {
  const row = asRecord(raw);
  const options = Array.isArray(row.duration_options_min)
    ? row.duration_options_min.filter((m): m is number => typeof m === "number" && m > 0)
    : [];
  const dueAtMs = Date.parse(String(row.due_at));
  const serverNowMs = Date.parse(String(row.server_now));
  const running = row.break === null ? null : asRecord(row.break);
  const startedAtMs = running === null ? 0 : Date.parse(String(running.started_at));
  const runningMin = running === null ? 0 : running.duration_min;
  if (
    typeof row.enabled !== "boolean"
    || options.length === 0
    || typeof row.default_duration_min !== "number"
    || typeof row.mandatory_after_min !== "number"
    || !Number.isFinite(dueAtMs)
    || !Number.isFinite(serverNowMs)
    || !Number.isFinite(startedAtMs)
    || typeof runningMin !== "number"
  ) {
    throw mobileV2MalformedPayload("read_fieldops_break_v1");
  }
  return {
    enabled: row.enabled,
    durationOptionsMin: options,
    defaultDurationMin: options.includes(row.default_duration_min) ? row.default_duration_min : options[0]!,
    mandatoryAfterMin: row.mandatory_after_min,
    dueAtMs,
    clockOffsetMs: serverNowMs - receivedAtMs,
    running: running === null ? null : { startedAtMs, durationMin: runningMin },
  };
}

/** Breaks are never queued: a start replayed later would record the wrong time. */
async function callBreakRpc(ctx: MobileV2RpcContext, name: string, params: Record<string, unknown>): Promise<MobileV2BreakState> {
  const raw = await callRpcOrEnqueue({ ...ctx, outbox: undefined }, name, params);
  return parseMobileV2BreakState(raw, Date.now());
}

const breakKey = (opsSessionId: string | null) => ["mobile-v2", "break", opsSessionId] as const;

export function useMobileV2BreakQuery(opsSessionId: string | null): UseQueryResult<MobileV2BreakState, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2BreakState, Error>({
    queryKey: breakKey(opsSessionId),
    enabled: opsSessionId !== null && ctx.supabase !== null,
    // Keeps a running break on screen for a whole shift without a connection.
    gcTime: Infinity,
    queryFn: () => callBreakRpc(ctx, "read_fieldops_break_v1", { p_ops_session_id: opsSessionId }),
  });
}

/** Starts a break of `minutes`, or ends the running one when `minutes` is null. */
export function useMobileV2BreakMutation(
  opsSessionId: string | null,
): UseMutationResult<MobileV2BreakState, Error, number | null> {
  const ctx = useMobileV2Rpc();
  const queryClient = useQueryClient();
  return useMutation<MobileV2BreakState, Error, number | null>({
    mutationFn: (minutes) =>
      minutes === null
        ? callBreakRpc(ctx, "end_fieldops_break_v1", { p_ops_session_id: opsSessionId })
        : callBreakRpc(ctx, "start_fieldops_break_v1", { p_ops_session_id: opsSessionId, p_minutes: minutes }),
    onSuccess: (state) => queryClient.setQueryData(breakKey(opsSessionId), state),
  });
}

// ---------------------------------------------------------------------------
// Messages to dispatch
// ---------------------------------------------------------------------------

export interface MobileV2SupportTopic {
  readonly id: string;
  readonly labelEn: string;
  readonly labelAr: string;
  readonly icon: MobileV2IconName;
}

export function parseMobileV2SupportTopics(value: unknown): ReadonlyArray<MobileV2SupportTopic> {
  const rows = asRecord(value).topics;
  const topics = (Array.isArray(rows) ? rows : []).flatMap((entry): MobileV2SupportTopic[] => {
    const row = asRecord(entry);
    if (typeof row.key !== "string" || typeof row.label_en !== "string" || typeof row.label_ar !== "string") return [];
    const icon = typeof row.icon === "string" && row.icon in MOBILE_V2_ICONS ? (row.icon as MobileV2IconName) : "message";
    return [{ id: row.key, labelEn: row.label_en, labelAr: row.label_ar, icon }];
  });
  if (topics.length === 0) throw new Error("mobile_support_policy has no topics");
  return topics;
}

/** `fallback` is the showcase sample; a live shell shows policy topics or an error. */
export function useMobileV2SupportTopics(
  fallback: ReadonlyArray<MobileV2SupportTopic>,
): UseQueryResult<ReadonlyArray<MobileV2SupportTopic>, Error> {
  return useFieldopsPolicy({
    category: "mobile_support_policy",
    parse: parseMobileV2SupportTopics,
    fallback,
    requireResolved: true,
  });
}

/** The first dispatch contact a driver may call, or null when none has a phone number. */
export function selectMobileV2DispatchPhone(contacts: ReadonlyArray<MobileCommunicationContact>): string | null {
  const contact = contacts.find((c) =>
    ["dispatch", "dispatcher"].includes(c.role.trim().toLowerCase())
    && (c.phone ?? "").trim() !== ""
    && (c.allowedChannels.length === 0 || c.allowedChannels.includes("call")));
  return contact?.phone ?? null;
}

const parseDispatchPhone = (value: unknown): string | null =>
  selectMobileV2DispatchPhone(normalizeMobileCommunicationPolicy(value).supportContacts);

export function useMobileV2DispatchPhone(): string | null {
  return useFieldopsPolicy<string | null>({
    category: "communication_policy",
    parse: parseDispatchPhone,
    fallback: null,
  }).data ?? null;
}

export interface MobileV2SupportMessageInput {
  readonly topicId: string;
  readonly message: string;
}

/** "queued" only once the phone has really stored the message for later. */
export async function sendMobileV2SupportMessage(
  ctx: MobileV2RpcContext,
  input: MobileV2SupportMessageInput,
): Promise<"sent" | "queued"> {
  if (ctx.supabase === null) return "sent";
  const rpc = "submit_fieldops_support_message_v1";
  const trimmedMessage = input.message.trim();
  let key = newIdempotencyKey();
  let alreadyQueued = false;
  if (typeof ctx.outbox?.list === "function") {
    const pending = await ctx.outbox
      .list({ status: ["queued", "in_flight", "failed"], limit: 200 })
      .catch(() => []);
    const existing = pending.find(
      (entry) =>
        entry.rpc === rpc &&
        entry.args?.p_topic === input.topicId &&
        entry.args?.p_message === trimmedMessage &&
        typeof entry.args?.p_idempotency_key === "string" &&
        entry.args.p_idempotency_key.trim().length > 0,
    );
    if (existing && typeof existing.args?.p_idempotency_key === "string") {
      key = existing.args.p_idempotency_key;
      alreadyQueued = true;
    }
  }
  const args = { p_topic: input.topicId, p_message: trimmedMessage, p_idempotency_key: key };
  try {
    parseWriteEnvelope(await callRpcOrEnqueue({ ...ctx, outbox: undefined }, rpc, args), "sent");
    return "sent";
  } catch (error) {
    if (
      ctx.outbox === undefined ||
      !(isRetryableRpcError(error) || isRevokedSessionRpcError(error))
    ) {
      throw error;
    }
    if (!alreadyQueued) {
      await ctx.outbox.enqueue({ rpc, args });
    }
    return "queued";
  }
}

export function useMobileV2SupportMessageMutation(): UseMutationResult<"sent" | "queued", Error, MobileV2SupportMessageInput> {
  const ctx = useMobileV2Rpc();
  return useMutation({ mutationFn: (input: MobileV2SupportMessageInput) => sendMobileV2SupportMessage(ctx, input) });
}

// ---------------------------------------------------------------------------
// Inbox
// ---------------------------------------------------------------------------

export interface MobileV2InboxItem {
  readonly id: string;
  readonly topicLabelEn: string;
  readonly topicLabelAr: string;
  readonly body: string;
  readonly atMs: number;
  readonly read: boolean;
}

export interface MobileV2Inbox {
  readonly unreadCount: number;
  readonly items: ReadonlyArray<MobileV2InboxItem>;
}

export function parseMobileV2Inbox(raw: unknown): MobileV2Inbox {
  const row = asRecord(raw);
  if (!Array.isArray(row.items) || typeof row.unread_count !== "number") {
    throw mobileV2MalformedPayload("read_fieldops_inbox_v1");
  }
  const items = row.items.map((entry): MobileV2InboxItem => {
    const item = asRecord(entry);
    const atMs = Date.parse(String(item.sent_at));
    if (typeof item.id !== "string" || typeof item.body !== "string" || !Number.isFinite(atMs)) {
      throw mobileV2MalformedPayload("read_fieldops_inbox_v1");
    }
    return {
      id: item.id,
      topicLabelEn: typeof item.topic_label_en === "string" ? item.topic_label_en : "",
      topicLabelAr: typeof item.topic_label_ar === "string" ? item.topic_label_ar : "",
      body: item.body,
      atMs,
      read: item.is_read === true,
    };
  });
  return { unreadCount: row.unread_count, items };
}

const INBOX_KEY = ["mobile-v2", "inbox"] as const;

async function callInboxRpc(ctx: MobileV2RpcContext, name: string, params: Record<string, unknown>): Promise<MobileV2Inbox> {
  return parseMobileV2Inbox(await callRpcOrEnqueue({ ...ctx, outbox: undefined }, name, params));
}

/** False while the app is in the background. React Query only sees this by itself on web. */
function useAppInForeground(): boolean {
  const [inForeground, setInForeground] = React.useState(() => AppState.currentState !== "background");
  React.useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => setInForeground(state !== "background"));
    return () => subscription.remove();
  }, []);
  return inForeground;
}

export function useMobileV2InboxQuery(fixture: MobileV2Inbox): UseQueryResult<MobileV2Inbox, Error> {
  const ctx = useMobileV2Rpc();
  const inForeground = useAppInForeground();
  return useQuery<MobileV2Inbox, Error>({
    queryKey: INBOX_KEY,
    // No polling from a pocketed phone; coming back reads again when the last read is stale.
    enabled: inForeground,
    refetchInterval: ctx.supabase === null ? false : 60_000,
    ...fieldopsSurfaceQuery(ctx.supabase, fixture, () => callInboxRpc(ctx, "read_fieldops_inbox_v1", {})),
  });
}

export function useMobileV2InboxReadMutation(
  fixture: MobileV2Inbox,
): UseMutationResult<MobileV2Inbox, Error, ReadonlyArray<string>> {
  const ctx = useMobileV2Rpc();
  const queryClient = useQueryClient();
  return useMutation<MobileV2Inbox, Error, ReadonlyArray<string>>({
    mutationFn: (ids) =>
      ctx.supabase === null
        ? Promise.resolve({
            unreadCount: fixture.items.filter((item) => !item.read && !ids.includes(item.id)).length,
            items: fixture.items.map((item) => (ids.includes(item.id) ? { ...item, read: true } : item)),
          })
        : callInboxRpc(ctx, "mark_fieldops_inbox_read_v1", { p_message_ids: ids }),
    onSuccess: (inbox) => queryClient.setQueryData(INBOX_KEY, inbox),
  });
}

/** Refetches when the connection returns; React Native has no browser reconnect event. */
export function useRefetchOnReconnect(online: boolean, refetch: () => unknown): void {
  const wasOnline = React.useRef(online);
  React.useEffect(() => {
    if (online && !wasOnline.current) void refetch();
    wasOnline.current = online;
  }, [online, refetch]);
}
