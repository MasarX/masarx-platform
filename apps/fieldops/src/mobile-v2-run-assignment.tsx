// The driver's answer to a route dispatch gave them: accept it, or decline it
// with a reason. The server allows the assigned driver to answer, and asks for
// an acknowledgement before an acceptance.

import * as React from "react";
import { Text as NativeText } from "react-native";
import { useMutation, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { createFieldOpsText } from "./mobile-v2-text";

import { getStrings, resolveLocaleCode } from "./i18n";
import { FxButton, FxCard, FxCol, FxRow } from "./mobile-v2-primitives";
import {
  callRpc,
  isMobileV2RpcAccessDenied,
  mobileV2MalformedPayload,
  newIdempotencyKey,
  useMobileV2Rpc,
} from "./mobile-v2-rpc-hooks";
import type { MobileV2RouteAssignmentAnswer } from "./mobile-v2-route-screen";
import { MobileV2NoteSheet } from "./mobile-v2-sheet-note";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);
const RESPOND_RPC = "respond_route_run_assignment_v1";

type ResponseStatus = "acknowledged" | "accepted" | "refused";

/** The statuses to send, in order. The server refuses "accepted" straight after "assigned". */
export function planMobileV2AssignmentSteps(
  current: MobileV2RouteAssignmentAnswer["status"],
  answer: "accepted" | "refused",
): ReadonlyArray<ResponseStatus> {
  return answer === "accepted" && current === "assigned" ? ["acknowledged", "accepted"] : [answer];
}

export type MobileV2AssignmentAnswerInput =
  | { readonly answer: "accepted" }
  | { readonly answer: "refused"; readonly reason: string };

/**
 * Answers are never queued: dispatch may give the route to someone else before
 * a queued answer is sent. A repeated status is a no-op on the server.
 */
export function useMobileV2AssignmentAnswer(
  assignment: MobileV2RouteAssignmentAnswer,
): UseMutationResult<void, Error, MobileV2AssignmentAnswerInput> {
  const ctx = useMobileV2Rpc();
  const queryClient = useQueryClient();
  return useMutation<void, Error, MobileV2AssignmentAnswerInput>({
    networkMode: "always",
    mutationFn: async (input) => {
      for (const status of planMobileV2AssignmentSteps(assignment.status, input.answer)) {
        const raw = await callRpc({
          supabase: ctx.supabase,
          schema: "api",
          name: RESPOND_RPC,
          params: {
            p_input: {
              route_run_id: assignment.routeRunId,
              response_status: status,
              idempotency_key: newIdempotencyKey(),
              actor_system: "fieldops_mobile_v2",
              ...(input.answer === "refused" ? { refusal_reason: input.reason.trim() } : {}),
            },
          },
          attestRpc: ctx.attestRpc,
        });
        const row = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | null | undefined;
        if (row?.route_run_id !== assignment.routeRunId || row.assignment_status !== status) {
          throw mobileV2MalformedPayload(RESPOND_RPC);
        }
      }
    },
    // A failed second step still moved the assignment, so the screen reads it again either way.
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["mobile-v2"] }),
  });
}

export function MobileV2RunAssignmentCard(props: {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly assignment: MobileV2RouteAssignmentAnswer;
  readonly onToast: (message: string, kind: "success" | "danger") => void;
}): React.ReactElement {
  const { theme, assignment, onToast } = props;
  const copy = getStrings(resolveLocaleCode(props.locale)).runAssignment;
  const answer = useMobileV2AssignmentAnswer(assignment);
  const [declining, setDeclining] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const [declineError, setDeclineError] = React.useState<string | undefined>(undefined);
  const refused = assignment.status === "refused";
  const failure = (error: Error, fallback: string): string => (isMobileV2RpcAccessDenied(error) ? copy.notYours : fallback);

  return (
    <FxCard theme={theme}>
      <FxCol gap={MOBILE_V2_SPACING.xl}>
        <FxCol gap={2}>
          <Text
            style={{
              fontSize: 17,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              color: refused ? theme.warning : theme.ink,
              fontFamily: MOBILE_V2_FONT_SANS,
            }}
          >
            {refused ? copy.declinedTitle : copy.title}
          </Text>
          <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
            {refused ? copy.declinedBody : copy.body}
          </Text>
        </FxCol>
        {refused ? null : (
          <FxRow gap={MOBILE_V2_SPACING.xl}>
            <FxButton
              theme={theme}
              variant="ghost"
              disabled={answer.isPending}
              onPress={() => {
                setReason("");
                setDeclineError(undefined);
                setDeclining(true);
              }}
              accessibilityLabel={copy.declineLabel}
              style={{ flex: 1 }}
            >
              {copy.decline}
            </FxButton>
            <FxButton
              theme={theme}
              variant="soft"
              icon="check"
              disabled={answer.isPending}
              onPress={() => answer.mutate({ answer: "accepted" }, {
                onSuccess: () => onToast(copy.accepted, "success"),
                onError: (error) => onToast(failure(error, copy.acceptFailed), "danger"),
              })}
              accessibilityLabel={copy.acceptLabel}
              style={{ flex: 1 }}
            >
              {answer.isPending ? copy.sending : copy.accept}
            </FxButton>
          </FxRow>
        )}
      </FxCol>
      {declining ? (
        <MobileV2NoteSheet
          theme={theme}
          locale={props.locale}
          visible
          onClose={() => { if (!answer.isPending) setDeclining(false); }}
          title={copy.declineLabel}
          prompt={copy.reasonPrompt}
          placeholder={copy.reasonPlaceholder}
          requiredMessage={copy.reasonRequired}
          errorMessage={declineError}
          value={reason}
          onChangeValue={setReason}
          confirmLabel={answer.isPending ? copy.sending : copy.declineLabel}
          destructive
          pending={answer.isPending}
          onConfirm={() => {
            setDeclineError(undefined);
            answer.mutate({ answer: "refused", reason }, {
              onSuccess: () => {
                setDeclining(false);
                onToast(copy.declinedTitle, "success");
              },
              onError: (error) => setDeclineError(failure(error, copy.declineFailed)),
            });
          }}
        />
      ) : null}
    </FxCard>
  );
}
