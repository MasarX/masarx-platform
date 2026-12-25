// Ask dispatch to move a stop to another driver. The server decides who may
// ask and which drivers are offered; the stop stays with this driver until
// dispatch approves.

import * as React from "react";
import { Text as NativeText } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFieldOpsText } from "./mobile-v2-text";

import { formatFieldOpsTemplate, getStrings, isolateFieldOpsValue, resolveLocaleCode } from "./i18n";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { FxButton, FxCol } from "./mobile-v2-primitives";
import {
  callRpc,
  fieldopsSurfaceQuery,
  newIdempotencyKey,
  useMobileV2Rpc,
  type MobileV2RpcContext,
  type MobileV2SupabaseClient,
} from "./mobile-v2-rpc-hooks";
import { MobileV2ReassignSheet, type MobileV2ReassignCandidate } from "./mobile-v2-sheet-reassign";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

const REASSIGN_FUNCTION = "fieldops-reassignment-request";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MobileV2ReassignFailure = "forbidden" | "failed";

export class MobileV2ReassignError extends Error {
  constructor(readonly code: MobileV2ReassignFailure) {
    super(code);
    this.name = "MobileV2ReassignError";
  }
}

export type MobileV2ReassignResult =
  | { readonly kind: "sent"; readonly requestId: string }
  | { readonly kind: "queued" };

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const known = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

export function parseMobileV2ReassignCandidates(raw: unknown): ReadonlyArray<MobileV2ReassignCandidate> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown): MobileV2ReassignCandidate[] => {
    const row = record(entry);
    const id = text(row.value);
    if (!UUID.test(id)) return [];
    const meta = record(row.metadata);
    const code = text(meta.driver_code);
    const label = text(row.label);
    return [{
      id,
      // The server falls back to the raw id when a driver has no name or code.
      name: label === "" || label === id ? code : label,
      code: code === "" ? null : code,
      etaMin: known(meta.eta_min),
      capacityLeft: known(meta.capacity_left),
      distanceKm: known(meta.distance_km),
    }].filter((candidate) => candidate.name !== "");
  });
}

/** Drivers this stop may be offered to. Empty when the person may not ask, so the action stays hidden. */
export function useMobileV2ReassignCandidates(
  stopId: string | null,
  preview: ReadonlyArray<MobileV2ReassignCandidate>,
): ReadonlyArray<MobileV2ReassignCandidate> {
  const ctx = useMobileV2Rpc();
  const query = useQuery<ReadonlyArray<MobileV2ReassignCandidate>, Error>({
    queryKey: ["mobile-v2", "reassign-candidates", stopId],
    ...fieldopsSurfaceQuery(ctx.supabase, preview, async (supabase) =>
      parseMobileV2ReassignCandidates(await callRpc({
        supabase,
        name: "fieldops_reassignment_candidates_v1",
        params: { p_stop_id: stopId },
      }))),
    enabled: stopId !== null,
    retry: false,
    staleTime: 5 * 60_000,
  });
  return stopId === null || query.isError ? [] : query.data ?? [];
}

export async function submitMobileV2ReassignRequest(
  ctx: Pick<MobileV2RpcContext, "outbox"> & { readonly supabase: MobileV2SupabaseClient },
  input: { readonly stopId: string; readonly driverId: string; readonly reason: string; readonly key: string },
): Promise<MobileV2ReassignResult> {
  const { data: auth } = await ctx.supabase.auth.getSession();
  const actorId = auth.session?.user.id;
  if (actorId === undefined) throw new MobileV2ReassignError("forbidden");
  const body = {
    p_idempotency_key: input.key,
    p_expected_actor_user_id: actorId,
    p_action_key: "route_stops.request_reassignment",
    p_resource_key: "route_stops",
    p_selection_ids: [input.stopId],
    p_selection_id: input.stopId,
    p_selection_count: 1,
    p_params: { payload: { target_driver_id: input.driverId, reason: input.reason.trim() } },
  };
  const { data, error } = await ctx.supabase.functions.invoke<unknown>(REASSIGN_FUNCTION, { body });
  if (error !== null) {
    const failure = error as { readonly name?: string; readonly context?: { readonly status?: number } };
    // Only a request that never reached the server is kept to send later.
    if (failure.name === "FunctionsFetchError" && ctx.outbox !== undefined) {
      await ctx.outbox.enqueue({ id: input.key, rpc: REASSIGN_FUNCTION, args: body, transport: "edge" });
      return { kind: "queued" };
    }
    throw new MobileV2ReassignError(failure.context?.status === 403 ? "forbidden" : "failed");
  }
  const reply = record(data);
  const requestId = text(reply.request_id);
  if (reply.ok !== true || !UUID.test(requestId) || !UUID.test(text(reply.dispatch_task_id))) {
    throw new MobileV2ReassignError("failed");
  }
  return { kind: "sent", requestId };
}

export function MobileV2StopReassignSheet(props: {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly stopId: string;
  readonly customer: string;
  readonly candidates: ReadonlyArray<MobileV2ReassignCandidate>;
  readonly onClose: () => void;
}): React.ReactElement {
  const { theme, locale } = props;
  const copy = getStrings(resolveLocaleCode(locale)).reassignSheet;
  const ctx = useMobileV2Rpc();
  const [driverId, setDriverId] = React.useState<string | null>(null);
  const [reason, setReason] = React.useState("");
  // One key per driver and reason, so trying the same request again never files it twice.
  const attempt = React.useRef({ request: "", key: "" });
  const submit = useMutation<MobileV2ReassignResult, Error, { readonly driverId: string; readonly reason: string }>({
    // A request made without a connection must reach the queue instead of waiting paused.
    networkMode: "always",
    mutationFn: async (input) => {
      const request = JSON.stringify([props.stopId, input.driverId, input.reason.trim()]);
      if (attempt.current.request !== request) attempt.current = { request, key: newIdempotencyKey() };
      if (ctx.supabase === null) return { kind: "sent", requestId: "" };
      return submitMobileV2ReassignRequest(
        { supabase: ctx.supabase, outbox: ctx.outbox },
        { stopId: props.stopId, ...input, key: attempt.current.key },
      );
    },
  });
  const driver = props.candidates.find((candidate) => candidate.id === driverId)?.name ?? "";
  if (submit.data !== undefined) {
    const sent = submit.data.kind === "sent";
    const requestId = submit.data.kind === "sent" ? submit.data.requestId : "";
    const lines = [
      formatFieldOpsTemplate(sent ? copy.sentBody : copy.queuedBody, { name: driver }, locale),
      copy.keepStop,
      ...(requestId === ""
        ? []
        : [formatFieldOpsTemplate(copy.reference, { id: requestId.slice(0, 8).toUpperCase() }, locale)]),
    ];
    return (
      <MobileV2BottomSheet
        theme={theme}
        visible
        onClose={props.onClose}
        title={sent ? copy.sentTitle : copy.queuedTitle}
        subtitle={isolateFieldOpsValue(props.customer, locale)}
        primary={
          <FxButton theme={theme} variant="primary" full size="lg" icon="check" onPress={props.onClose} accessibilityLabel={copy.done}>
            {copy.done}
          </FxButton>
        }
      >
        <FxCol gap={MOBILE_V2_SPACING.lg} style={{ paddingVertical: MOBILE_V2_SPACING.lg }}>
          {lines.map((line) => (
            <Text key={line} style={{ fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong, color: theme.ink, fontFamily: MOBILE_V2_FONT_SANS }}>
              {line}
            </Text>
          ))}
        </FxCol>
      </MobileV2BottomSheet>
    );
  }
  return (
    <MobileV2ReassignSheet
      theme={theme}
      locale={locale}
      visible
      onClose={props.onClose}
      stopRef={props.customer}
      candidates={props.candidates}
      selectedDriverId={driverId}
      reasonText={reason}
      onSelectDriver={setDriverId}
      onReasonChange={setReason}
      pending={submit.isPending}
      errorMessage={submit.error === null
        ? undefined
        : submit.error instanceof MobileV2ReassignError && submit.error.code === "forbidden"
          ? copy.forbidden
          : copy.failed}
      onConfirm={() => {
        if (driverId !== null && !submit.isPending) submit.mutate({ driverId, reason });
      }}
    />
  );
}
