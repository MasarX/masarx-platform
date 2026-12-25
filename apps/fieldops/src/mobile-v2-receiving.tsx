// Unload and receive: choose a transfer or trip, scan its parcels, undo a wrong
// scan, and finish with a reason when parcels are missing. A scan is sent at
// once, or kept in the outbox while offline; undo and finish need a connection.

import * as React from "react";
import { TextInput } from "react-native";
import { useQueryClient } from "@tanstack/react-query";

import { formatFieldOpsTemplate, type FieldOpsStrings } from "./i18n";
import { formatMobileV2UserError, readRpcErrorFields } from "./mobile-display-error";
import { RECEIVE_PIECE_RPC, readReceivingRefusal, receivingRefusalText } from "./mobile-receiving-refusal";
import { StatusText } from "./mobile-status-announcement";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { HkBody, HkLabel, HkList, HkRow, hkInput, hkText, useHkLocale } from "./mobile-v2-hub-kit";
import { useHubWrite } from "./mobile-v2-hub-rpc";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton } from "./mobile-v2-primitives";
import {
  RECEIVING_QUEUE_KEY,
  findReceivingPiece,
  keepReceivingCopy,
  receivingDetailKey,
  receivingDetailName,
  useQueuedReceivingScans,
  useReceivingDetail,
  useReceivingList,
  type ReceivingDetail,
  type ReceivingList,
  type ReceivingPiece,
  type ReceivingSource,
  type Saved,
} from "./mobile-v2-receiving-rpc";
import {
  MobileV2ReceivingListScreen,
  MobileV2ReceivingScanScreen,
  type ReceivingAnswer,
} from "./mobile-v2-receiving-screens";
import {
  callRpcOrEnqueue,
  isMobileV2ListLoading,
  isMobileV2WriteQueued,
  isRetryableRpcError,
  mobileV2MalformedPayload,
  newIdempotencyKey,
  useMobileV2Rpc,
} from "./mobile-v2-rpc-hooks";
import type { MobileV2Theme } from "./mobile-v2-themes";

const LIST_TAB = "mobile-receiving";
const SCAN_TAB = "mobile-receiving-scan";
const REASON_MAX = 500;
const MISSING_SHOWN = 20;

const samplePiece = (n: number, over: Partial<ReceivingPiece> = {}): ReceivingPiece => ({
  id: `sample-${n}`, barcode: `P-2284${n}`, tracking: null, boxNumber: 1, boxTotal: 1, cold: false,
  received: false, receivedAt: null, undoKey: null, ...over,
});
const SAMPLE_LIST: ReceivingList = {
  hub: null,
  sources: [
    { type: "transfer", id: "sample-transfer", code: "TR-1042", origin: "Jeddah Hub", ready: true, expected: 5, received: 1 },
    { type: "trip", id: "sample-trip", code: "TRIP-0913", origin: "Dammam Hub", ready: false, expected: 24, received: 0 },
  ],
};
const SAMPLE_DETAIL: ReceivingDetail = {
  code: "TR-1042",
  stage: "open",
  pieces: [
    samplePiece(1, { received: true, undoKey: "sample-key" }),
    samplePiece(2, { cold: true }),
    samplePiece(3, { boxTotal: 2 }),
    samplePiece(4, { boxNumber: 2, boxTotal: 2 }),
    samplePiece(5),
  ],
};

type OpenSource = Pick<ReceivingSource, "type" | "id" | "code">;

export interface UseMobileV2ReceivingInput {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly strings: FieldOpsStrings;
  readonly activeTabId: string;
  readonly setActiveTabId: (id: string) => void;
  /** The registered phone every scan is recorded against; null until it is known. */
  readonly deviceId: string | null;
  readonly online: boolean;
  readonly notify: (message: string, kind: "success" | "info" | "warning" | "danger") => void;
}

export function useMobileV2Receiving(input: UseMobileV2ReceivingInput) {
  const { theme, locale, strings, activeTabId, setActiveTabId, notify } = input;
  const copy = strings.receiving;
  const ctx = useMobileV2Rpc();
  const isShowcase = ctx.supabase === null;
  const online = isShowcase || input.online;
  const queryClient = useQueryClient();
  const write = useHubWrite();
  const onList = activeTabId === LIST_TAB;
  const onScan = activeTabId === SCAN_TAB;

  const [source, setSource] = React.useState<OpenSource | null>(null);
  const [returnTab, setReturnTab] = React.useState(LIST_TAB);
  const [answers, setAnswers] = React.useState<ReadonlyArray<ReceivingAnswer>>([]);
  const [finishing, setFinishing] = React.useState(false);
  const [checking, setChecking] = React.useState(0);
  const [reason, setReason] = React.useState("");
  const [sheetError, setSheetError] = React.useState<string | undefined>(undefined);
  const answerId = React.useRef(0);
  const inFlight = React.useRef(new Set<string>());

  const list = useReceivingList(onList, SAMPLE_LIST);
  const detail = useReceivingDetail(source, onScan, SAMPLE_DETAIL);
  const queued = useQueuedReceivingScans(onList || onScan);
  const ownQueued = queued.filter((s) => s.sourceId === source?.id && s.sourceType === source.type);

  const fill = (template: string, params: Record<string, string>): string => formatFieldOpsTemplate(template, params, locale);
  const num = (value: number): string => formatMobileV2Number(value, locale);
  const failure = (error: unknown): string => {
    const refusal = readReceivingRefusal(error);
    return refusal !== null
      ? receivingRefusalText(refusal, strings)
      : formatMobileV2UserError(error, strings.loaderHub.writeFailed, copy.scanDenied);
  };

  /** Shows the newest answer first and keeps the last problem visible while the next parcels are scanned. */
  const answer = (tone: ReceivingAnswer["tone"], icon: ReceivingAnswer["icon"], message: string, replaces?: number): number => {
    answerId.current += 1;
    const next = { id: answerId.current, tone, icon, message };
    setAnswers((before) => {
      const problem = before.find((a) => a.id !== replaces && (a.tone === "danger" || a.tone === "warning"));
      return problem === undefined || problem.message === message ? [next] : [next, problem];
    });
    return next.id;
  };

  const open = (next: OpenSource, from: string = LIST_TAB): void => {
    setSource({ type: next.type, id: next.id, code: next.code });
    setReturnTab(from);
    setAnswers([]);
    setFinishing(false);
    setActiveTabId(SCAN_TAB);
  };

  /** Puts one confirmed change into the open list without waiting for a new read. */
  const applyPiece = async (at: OpenSource, pieceId: string, change: Partial<ReceivingPiece>): Promise<void> => {
    const key = receivingDetailKey(at.type, at.id);
    // An older read that is still running must not undo this change.
    await queryClient.cancelQueries({ queryKey: key });
    const next = queryClient.setQueryData<Saved<ReceivingDetail>>(key, (before) => before === undefined ? before : {
      ...before,
      value: { ...before.value, pieces: before.value.pieces.map((p) => p.id === pieceId ? { ...p, ...change } : p) },
    });
    if (!isShowcase && next !== undefined) await keepReceivingCopy(ctx, receivingDetailName(at.type, at.id), next.value);
  };

  const scan = async (code: string): Promise<void> => {
    const at = source;
    const pieces = detail.data?.value.pieces;
    if (at === null || pieces === undefined) return;
    const piece = findReceivingPiece(pieces, code);
    const label = piece?.barcode ?? code;
    if (inFlight.current.has(label)) return;
    if (ownQueued.some((s) => s.state === "waiting" && s.code.toUpperCase() === label.toUpperCase())) {
      answer("info", "clock", fill(copy.waitingBefore, { code: label }));
      return;
    }
    const refused = (refusal: keyof typeof copy.refusals, replaces?: number): void => {
      answer(
        refusal === "receiving_already_received" ? "warning" : "danger",
        "alert",
        fill(copy.refusedScan, { code: label, reason: receivingRefusalText(refusal, strings) }),
        replaces,
      );
    };
    if (piece?.received === true) {
      refused("receiving_already_received");
      if (!isShowcase && online) void detail.refetch();
      return;
    }
    const capturedAt = new Date().toISOString();
    const key = newIdempotencyKey();
    const accept = async (replaces?: number): Promise<void> => {
      if (piece !== undefined) await applyPiece(at, piece.id, { received: true, receivedAt: capturedAt, undoKey: key });
      else await detail.refetch();
      answer("success", "check", fill(copy.accepted, { code: label }), replaces);
    };
    if (isShowcase) {
      if (piece === undefined) refused("receiving_unknown");
      else await accept();
      return;
    }
    if (input.deviceId === null) {
      answer("danger", "alert", copy.phoneNotReady);
      return;
    }
    inFlight.current.add(label);
    setChecking(inFlight.current.size);
    const pending = answer("neutral", "clock", fill(copy.checking, { code: label }));
    try {
      // A code that is not on the list is only asked about: kept offline it would just be refused later.
      const raw = await callRpcOrEnqueue(piece === undefined ? { ...ctx, outbox: undefined } : ctx, RECEIVE_PIECE_RPC, {
        p_scan: {
          source_type: at.type,
          source_id: at.id,
          barcode: label,
          idempotency_key: key,
          device_id: input.deviceId,
          captured_at: capturedAt,
          metadata: { source: "mobile" },
        },
      });
      if (raw === null || typeof raw !== "object" || (raw as { state?: unknown }).state !== "accepted") {
        throw mobileV2MalformedPayload(RECEIVE_PIECE_RPC);
      }
      await accept(pending);
    } catch (error) {
      const refusal = readReceivingRefusal(error);
      if (isMobileV2WriteQueued(error)) {
        await queryClient.invalidateQueries({ queryKey: RECEIVING_QUEUE_KEY });
        answer("info", "clock", fill(copy.waiting, { code: label }), pending);
      } else if (refusal !== null) {
        refused(refusal, pending);
        void detail.refetch();
      } else if (piece === undefined && isRetryableRpcError(error)) {
        answer("warning", "alert", fill(copy.notOnSavedList, { code: label }), pending);
      } else {
        answer("danger", "alert", readRpcErrorFields(error).code === "42501"
          ? copy.scanDenied
          : fill(copy.scanFailed, { code: label }), pending);
        void detail.refetch();
      }
    } finally {
      inFlight.current.delete(label);
      setChecking(inFlight.current.size);
    }
  };

  const undo = (piece: ReceivingPiece): void => {
    const at = source;
    if (at === null || piece.undoKey === null) return;
    void write.send("undo_fieldops_piece_receipt_v1", (key) => ({ p_scan_key: piece.undoKey, p_idempotency_key: key })).then(
      async (done) => {
        if (done === null) return;
        await applyPiece(at, piece.id, { received: false, receivedAt: null, undoKey: null });
        if (!isShowcase) void detail.refetch();
        setAnswers([]);
        notify(fill(copy.undone, { code: piece.barcode }), "success");
      },
      (error: unknown) => notify(failure(error), "danger"),
    );
  };

  const missing = (detail.data?.value.pieces ?? []).filter((p) => !p.received);

  const sendFinish = (missingCount: number, onFail: (message: string) => void): void => {
    const at = source;
    if (at === null) return;
    void write.send("finish_fieldops_receiving_v1", (key) => ({
      p_source_type: at.type,
      p_source_id: at.id,
      p_missing: missingCount,
      p_reason: missingCount === 0 ? null : reason.trim(),
      p_device_id: input.deviceId,
      p_idempotency_key: key,
    })).then(
      (done) => {
        if (done === null) return;
        setFinishing(false);
        setActiveTabId(returnTab);
        notify(
          fill(missingCount === 0 ? copy.finished : copy.finishedShort, { code: at.code, count: num(missingCount) }),
          missingCount === 0 ? "success" : "warning",
        );
      },
      (error: unknown) => onFail(failure(error)),
    );
  };

  /** Reads the list once more, so the parcels shown as missing are the ones missing now. */
  const startFinish = async (): Promise<void> => {
    if (!isShowcase && input.deviceId === null) {
      notify(copy.phoneNotReady, "warning");
      return;
    }
    const fresh = isShowcase ? detail.data : (await detail.refetch()).data;
    if (fresh === undefined || fresh.saved) {
      notify(copy.offlineFinish, "warning");
      return;
    }
    if (fresh.value.stage !== "open") return;
    const count = fresh.value.pieces.filter((p) => !p.received).length;
    if (count === 0) {
      sendFinish(0, (message) => notify(message, "danger"));
      return;
    }
    setReason("");
    setSheetError(undefined);
    setFinishing(true);
  };

  const wrap = (
    read: { readonly isLoading: boolean; readonly data: unknown; readonly isError: boolean; readonly error: unknown; readonly refetch: () => unknown },
    children: React.ReactNode,
  ): React.ReactElement => (
    <MobileV2ListStateView
      theme={theme}
      locale={locale}
      isLoading={isMobileV2ListLoading(read)}
      isError={read.isError && read.data === undefined}
      errorMessage={formatMobileV2UserError(read.error, strings.loaderHub.readFailed, strings.loaderHub.denied)}
      onRetry={() => { void read.refetch(); }}
    >
      {read.data === undefined ? null : children}
    </MobileV2ListStateView>
  );

  const screen = onList ? {
    title: copy.title,
    sub: list.data?.value.hub ?? "",
    onBack: () => setActiveTabId("mobile-loader-today"),
    body: wrap(list, list.data === undefined ? null : (
      <MobileV2ReceivingListScreen
        theme={theme}
        locale={locale}
        sources={list.data.value.sources}
        saved={list.data.saved}
        queued={queued}
        onOpen={(next) => {
          if (next.ready) open(next);
          else setActiveTabId("mobile-inbound-dock");
        }}
      />
    )),
  } : onScan ? {
    title: source?.code ?? copy.title,
    sub: source === null ? "" : source.type === "transfer" ? copy.kindTransfer : copy.kindTrip,
    onBack: () => setActiveTabId(returnTab),
    body: wrap(detail, detail.data === undefined ? null : (
      <MobileV2ReceivingScanScreen
        key={source?.id}
        theme={theme}
        locale={locale}
        detail={detail.data.value}
        saved={detail.data.saved}
        online={online}
        queued={ownQueued}
        answers={answers}
        busy={write.busy || checking > 0}
        onCode={(code) => { void scan(code); }}
        onSampleScan={isShowcase ? () => { void scan(missing[0]?.barcode ?? "P-22841"); } : undefined}
        onUndo={undo}
        onFinish={() => { void startFinish(); }}
      />
    )),
  } : null;

  const sheet = (
    <FinishSheet
      theme={theme}
      locale={locale}
      visible={finishing && onScan && missing.length > 0}
      code={source?.code ?? ""}
      missing={missing}
      reason={reason}
      onReason={setReason}
      error={sheetError}
      busy={write.busy}
      onClose={() => setFinishing(false)}
      onConfirm={() => {
        setSheetError(undefined);
        sendFinish(missing.length, setSheetError);
      }}
    />
  );
  return { screen, sheet, open };
}

function FinishSheet(props: {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly visible: boolean;
  readonly code: string;
  readonly missing: ReadonlyArray<ReceivingPiece>;
  readonly reason: string;
  readonly onReason: (reason: string) => void;
  readonly error: string | undefined;
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}): React.ReactElement {
  const { theme, missing } = props;
  const { strings, num, fill, direction } = useHkLocale(props.locale);
  const copy = strings.receiving;
  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={fill(copy.missingCount, { count: num(missing.length) })}
      subtitle={props.code}
      primary={(
        <FxButton
          theme={theme}
          variant="primary"
          full
          size="lg"
          disabled={props.busy || props.reason.trim() === ""}
          onPress={props.onConfirm}
        >
          {copy.finishShort}
        </FxButton>
      )}
    >
      <HkBody locale={props.locale}>
        <HkList theme={theme}>
          {missing.slice(0, MISSING_SHOWN).map((p) => <HkRow key={p.id} theme={theme} title={p.barcode} code />)}
          {missing.length > MISSING_SHOWN ? (
            <HkRow theme={theme} title={fill(copy.moreMissing, { count: num(missing.length - MISSING_SHOWN) })} titleTone="muted" />
          ) : null}
        </HkList>
        <HkLabel theme={theme}>{copy.reasonLabel}</HkLabel>
        <TextInput
          value={props.reason}
          onChangeText={props.onReason}
          editable={!props.busy}
          multiline
          maxLength={REASON_MAX}
          accessibilityLabel={copy.reasonLabel}
          style={{ ...hkInput(theme, direction), minHeight: 84, textAlignVertical: "top" }}
        />
        {props.error === undefined ? null : (
          <StatusText politeness="assertive" style={{ ...hkText(theme).sub, color: theme.danger, writingDirection: direction }}>
            {props.error}
          </StatusText>
        )}
      </HkBody>
    </MobileV2BottomSheet>
  );
}
