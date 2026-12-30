// Wires breaks, the inbox and messages to dispatch into the FieldOps V2 shell.
// The shell places the pieces: a break row, an app-bar bell, the inbox tab and
// the two sheets.

import * as React from "react";

import { getStrings, resolveLocaleCode } from "./i18n";
import { MOBILE_V2_PREVIEW_INBOX, MOBILE_V2_PREVIEW_SUPPORT_TOPICS } from "./fixtures";
import {
  useMobileV2BreakMutation,
  useMobileV2BreakQuery,
  useMobileV2DispatchPhone,
  useMobileV2InboxQuery,
  useMobileV2InboxReadMutation,
  useMobileV2SupportMessageMutation,
  useMobileV2SupportTopics,
  useRefetchOnReconnect,
} from "./mobile-v2-driver-comms";
import { MobileV2InboxBell, MobileV2InboxScreen } from "./mobile-v2-inbox-screen";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import {
  isMobileV2ListLoading,
  isMobileV2RpcAccessDenied,
  useMobileV2Rpc,
} from "./mobile-v2-rpc-hooks";
import { MobileV2BreakEntry, MobileV2BreakSheet } from "./mobile-v2-sheet-break";
import { MobileV2SupportSheet } from "./mobile-v2-sheet-support";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2DriverCommsInput {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly timeZone: string | null;
  readonly online: boolean;
  /** The driver's open shift; breaks exist only inside one. */
  readonly opsSessionId: string | null;
  readonly onOpenInbox: () => void;
  readonly onCallPhone: (phone: string) => void;
  readonly onToast: (message: string, kind: "success" | "info" | "danger") => void;
}

export interface MobileV2DriverComms {
  /** Null without an open shift, or when the tenant turned breaks off. */
  readonly breakEntry: React.ReactElement | null;
  /** The rest is null when the server does not let this user write to dispatch. */
  readonly inboxBell: React.ReactElement | null;
  readonly inbox: { readonly unreadCount: number; readonly open: () => void; readonly messageDispatch: () => void } | null;
  /** Opens the policy-backed support sheet from compact shell controls. */
  readonly openSupport: () => void;
  readonly inboxScreen: React.ReactElement;
  readonly sheets: React.ReactElement;
}

/** Renders its child every `periodMs` so only that child re-renders, not the shell. */
function Clock(props: {
  readonly periodMs: number;
  readonly children: (nowMs: number) => React.ReactElement;
}): React.ReactElement {
  const { periodMs } = props;
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  React.useEffect(() => {
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), periodMs);
    return () => clearInterval(timer);
  }, [periodMs]);
  return props.children(nowMs);
}

function breakErrorMessage(
  error: unknown,
  copy: ReturnType<typeof getStrings>["breakSheet"],
  fallback: string,
): string {
  if (isMobileV2RpcAccessDenied(error)) return copy.shiftClosed;
  return (error as { code?: unknown } | null)?.code === "P0002" ? copy.profileMissing : fallback;
}

export function useMobileV2DriverComms(input: MobileV2DriverCommsInput): MobileV2DriverComms {
  const { theme, locale, timeZone, online, opsSessionId, onToast } = input;
  const strings = getStrings(resolveLocaleCode(locale));
  const isShowcase = useMobileV2Rpc().supabase === null;
  const [sheet, setSheet] = React.useState<"break" | "support" | null>(null);
  const closeSheet = React.useCallback(() => setSheet(null), []);

  const breakQuery = useMobileV2BreakQuery(opsSessionId);
  const breakMutation = useMobileV2BreakMutation(opsSessionId);
  const breakState = breakQuery.data;
  const hasShift = opsSessionId !== null && !isShowcase;
  const breakOffered = hasShift && (breakState === undefined || breakState.enabled || breakState.running !== null);
  const tickMs = breakState?.running != null ? 1000 : 30_000;
  const breakError = breakMutation.error !== null
    ? breakErrorMessage(
        breakMutation.error,
        strings.breakSheet,
        breakMutation.variables === null ? strings.breakSheet.endFailed : strings.breakSheet.startFailed,
      )
    : breakState === undefined && breakQuery.isError
      ? breakErrorMessage(breakQuery.error, strings.breakSheet, strings.breakSheet.loadFailed)
      : null;

  const inboxQuery = useMobileV2InboxQuery(MOBILE_V2_PREVIEW_INBOX);
  const inboxRead = useMobileV2InboxReadMutation(MOBILE_V2_PREVIEW_INBOX);
  const inboxAllowed = !isMobileV2RpcAccessDenied(inboxQuery.error);
  const unreadCount = inboxQuery.data?.unreadCount ?? 0;

  const topics = useMobileV2SupportTopics(MOBILE_V2_PREVIEW_SUPPORT_TOPICS);
  const dispatchPhone = useMobileV2DispatchPhone();
  const sendMessage = useMobileV2SupportMessageMutation();
  const [topicId, setTopicId] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState("");

  useRefetchOnReconnect(online && hasShift, breakQuery.refetch);
  useRefetchOnReconnect(online, inboxQuery.refetch);

  const openBreak = (): void => {
    breakMutation.reset();
    if (online) void breakQuery.refetch();
    setSheet("break");
  };
  const openSupport = (): void => {
    sendMessage.reset();
    setSheet("support");
  };
  const submitMessage = (): void => {
    if (topicId === null || sendMessage.isPending) return;
    sendMessage.mutate({ topicId, message }, {
      onSuccess: (outcome) => {
        setTopicId(null);
        setMessage("");
        closeSheet();
        onToast(
          outcome === "sent" ? strings.supportSheet.sentToast : strings.supportSheet.queuedToast,
          outcome === "sent" ? "success" : "info",
        );
      },
    });
  };

  return {
    breakEntry: breakOffered ? (
      <Clock periodMs={tickMs}>
        {(nowMs) => (
          <MobileV2BreakEntry
            theme={theme}
            state={breakState}
            nowMs={nowMs}
            locale={locale}
            timeZone={timeZone}
            onPress={openBreak}
          />
        )}
      </Clock>
    ) : null,
    inboxBell: inboxAllowed ? (
      <MobileV2InboxBell theme={theme} unreadCount={unreadCount} locale={locale} onPress={input.onOpenInbox} />
    ) : null,
    inbox: inboxAllowed ? { unreadCount, open: input.onOpenInbox, messageDispatch: openSupport } : null,
    openSupport,
    inboxScreen: (
      <MobileV2ListStateView
        theme={theme}
        locale={locale}
        isLoading={isMobileV2ListLoading(inboxQuery)}
        isError={inboxQuery.isError && inboxQuery.data === undefined}
        errorMessage={strings.inboxScreen.loadFailed}
        retryLabel={strings.liveReads.retry}
        onRetry={() => { void inboxQuery.refetch(); }}
      >
        {inboxQuery.data !== undefined ? (
          <MobileV2InboxScreen
            theme={theme}
            inbox={inboxQuery.data}
            locale={locale}
            timeZone={timeZone}
            busy={inboxRead.isPending}
            onMarkRead={(ids) =>
              inboxRead.mutate(ids, { onError: () => onToast(strings.inboxScreen.markFailed, "danger") })}
            onMessageDispatch={openSupport}
          />
        ) : null}
      </MobileV2ListStateView>
    ),
    sheets: (
      <>
        {sheet === "break" && breakOffered ? (
          <Clock periodMs={tickMs}>
            {(nowMs) => (
              <MobileV2BreakSheet
                theme={theme}
                visible
                onClose={closeSheet}
                state={breakState}
                nowMs={nowMs}
                locale={locale}
                timeZone={timeZone}
                online={online}
                busy={breakMutation.isPending}
                errorMessage={breakError}
                onStart={(minutes) => breakMutation.mutate(minutes)}
                onEnd={() => breakMutation.mutate(null)}
                onRetry={() => { void breakQuery.refetch(); }}
              />
            )}
          </Clock>
        ) : null}
        <MobileV2SupportSheet
          theme={theme}
          visible={sheet === "support"}
          onClose={closeSheet}
          topics={topics.data}
          topicsFailed={topics.isError}
          onRetryTopics={() => { void topics.refetch(); }}
          selectedTopicId={topicId}
          message={message}
          online={online}
          busy={sendMessage.isPending}
          errorMessage={sendMessage.isError ? strings.supportSheet.sendFailed : null}
          locale={locale}
          onSelectTopic={setTopicId}
          onMessageChange={setMessage}
          onSubmit={submitMessage}
          onCallDispatch={dispatchPhone === null ? undefined : () => input.onCallPhone(dispatchPhone)}
        />
      </>
    ),
  };
}
