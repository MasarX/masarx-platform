// "Can't deliver": one reason from the policy, the note and photo that reason
// needs, then save. Replaces the delivery steps while it is open.

import * as React from "react";
import { Pressable, ScrollView, Text as NativeText, TextInput, View } from "react-native";
import { StatusText } from "./mobile-status-announcement";
import { createFieldOpsText } from "./mobile-v2-text";
import { formatFieldOpsList, type FieldOpsStrings } from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { MIN_TOUCH_TARGET_PX } from "./mobile-a11y-audit";
import { FxButton, FxCard, FxChipButton, FxListCard, FxRow, FxSectionHead } from "./mobile-v2-primitives";
import {
  resolveMobileV2PodFailReasonLabel,
  resolvePodSubmitGate,
  type MobileV2PodFailReason,
} from "./mobile-v2-pod-policy";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

const MISSING_KEY = { photo: "methodPhoto", note: "flagNote", escalate_ack: "missingEscalateAck" } as const;

function reasonRule(reason: MobileV2PodFailReason, pod: FieldOpsStrings["pod"]): string {
  return [
    reason.reattempt ? pod.ruleTryAgain : pod.ruleNoRetry,
    reason.photo && reason.note ? pod.rulePhotoAndNote : reason.photo ? pod.rulePhoto : reason.note ? pod.ruleNote : "",
    reason.escalate ? pod.ruleEscalate : "",
  ].filter(Boolean).join(" ");
}

export function MobileV2PodFailView(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly reasons: ReadonlyArray<MobileV2PodFailReason>;
  readonly hasPhoto: boolean;
  readonly onTakePhoto: () => void;
  /** The open camera, drawn under the photo button. */
  readonly camera: React.ReactNode;
  readonly submitting: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (reason: MobileV2PodFailReason, input: { readonly note: string | null; readonly escalateAcknowledged: boolean }) => void;
}): React.ReactElement {
  const t = props.theme;
  const pod = props.strings.pod;
  const [reasonCode, setReasonCode] = React.useState<string | null>(null);
  const [note, setNote] = React.useState("");
  const [escalateAcknowledged, setEscalateAcknowledged] = React.useState(false);
  const reason = props.reasons.find((entry) => entry.code === reasonCode) ?? null;
  const hasNote = note.trim() !== "";
  const gate = reason === null
    ? null
    : resolvePodSubmitGate(reason, { hasPhoto: props.hasPhoto, hasNote, escalateAcknowledged });
  const canSubmit = gate?.canSubmit === true && !props.submitting;
  const quickNotes = [pod.quickCalledTwice, pod.quickTomorrow, pod.quickNeighbor];
  const box = (on: boolean): React.ReactElement => (
    <View
      style={{
        width: 28,
        height: 28,
        borderRadius: 8,
        borderWidth: 2,
        borderColor: on ? t.accent : t.muted,
        backgroundColor: on ? t.accent : undefined,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {on ? <FxIcon name="check" size={16} color={t.accentInk} /> : null}
    </View>
  );
  const rowStyle = (on: boolean) => ({
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    columnGap: MOBILE_V2_SPACING["2xl"],
    paddingVertical: MOBILE_V2_SPACING["2xl"],
    paddingHorizontal: MOBILE_V2_SPACING["3xl"],
    backgroundColor: on ? t.accentSoft : undefined,
  }) as const;
  const titleStyle = {
    color: t.ink,
    fontSize: 15,
    fontFamily: MOBILE_V2_FONT_SANS,
    fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
  } as const;
  const subStyle = { color: t.muted, fontSize: MOBILE_V2_TYPE_SIZES.body, fontFamily: MOBILE_V2_FONT_SANS } as const;

  return (
    <>
      <ScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: MOBILE_V2_SPACING["4xl"], rowGap: MOBILE_V2_SPACING["2xl"] }}
      >
        <View accessibilityRole="radiogroup" accessibilityLabel={pod.failReason}>
          <FxListCard theme={t}>
            {props.reasons.map((entry) => {
              const on = entry.code === reasonCode;
              const label = resolveMobileV2PodFailReasonLabel(entry, props.strings);
              const rule = reasonRule(entry, pod);
              return (
                <Pressable
                  key={entry.code}
                  onPress={() => {
                    setReasonCode(entry.code);
                    setEscalateAcknowledged(false);
                  }}
                  accessibilityRole="radio"
                  accessibilityLabel={label}
                  accessibilityHint={rule}
                  accessibilityState={{ selected: on, checked: on }}
                  aria-checked={on}
                  style={rowStyle(on)}
                >
                  {box(on)}
                  <View style={{ flex: 1, minWidth: 0, rowGap: 2 }}>
                    <Text style={titleStyle}>{label}</Text>
                    <Text style={subStyle}>{rule}</Text>
                  </View>
                </Pressable>
              );
            })}
          </FxListCard>
        </View>

        {reason !== null ? (
          <>
            <FxCard theme={t}>
              <FxSectionHead theme={t} label={reason.note ? pod.noteRequired : pod.noteOptional} style={{ paddingTop: 0 }} />
              <View style={{ rowGap: MOBILE_V2_SPACING.lg }}>
                <FxRow gap={MOBILE_V2_SPACING.md} wrap>
                  {quickNotes.map((text) => {
                    const on = note.includes(text);
                    return (
                      <FxChipButton
                        key={text}
                        theme={t}
                        label={text}
                        accessibilityLabel={text}
                        selectable
                        active={on}
                        onPress={() => setNote((current) =>
                          current.includes(text)
                            ? current.replace(text, "").replace(/\s{2,}/g, " ").trim()
                            : [current.trim(), text].filter(Boolean).join(" "))}
                      />
                    );
                  })}
                </FxRow>
                <TextInput
                  value={note}
                  onChangeText={setNote}
                  accessibilityLabel={pod.failedNoteLabel}
                  placeholder={pod.failedNotePlaceholder}
                  placeholderTextColor={t.muted}
                  multiline
                  style={{
                    minHeight: 72,
                    borderRadius: MOBILE_V2_RADII.button,
                    borderWidth: 1,
                    borderColor: t.borderStrong,
                    backgroundColor: t.bg,
                    color: t.ink,
                    paddingHorizontal: MOBILE_V2_SPACING["2xl"],
                    paddingVertical: MOBILE_V2_SPACING.xl,
                    fontFamily: MOBILE_V2_FONT_SANS,
                    fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                    textAlignVertical: "top",
                  }}
                />
              </View>
            </FxCard>
            <Pressable
              onPress={props.onTakePhoto}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: props.hasPhoto }}
              aria-checked={props.hasPhoto}
              style={{
                minHeight: MIN_TOUCH_TARGET_PX + 4,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                columnGap: MOBILE_V2_SPACING.lg,
                borderRadius: MOBILE_V2_RADII.button,
                borderWidth: 1,
                borderColor: t.borderStrong,
                backgroundColor: props.hasPhoto ? t.successSoft : t.surfaceAlt,
              }}
            >
              <FxIcon name={props.hasPhoto ? "check" : "camera"} size={20} color={props.hasPhoto ? t.success : t.ink} />
              <Text style={{ ...titleStyle, color: props.hasPhoto ? t.success : t.ink }}>
                {props.hasPhoto ? pod.registered : pod.addPhoto}
              </Text>
            </Pressable>
            {props.camera}
            {reason.escalate ? (
              <FxListCard theme={t}>
                <Pressable
                  onPress={() => setEscalateAcknowledged((on) => !on)}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: escalateAcknowledged }}
                  aria-checked={escalateAcknowledged}
                  style={rowStyle(escalateAcknowledged)}
                >
                  {box(escalateAcknowledged)}
                  <Text style={{ ...titleStyle, flex: 1 }}>{pod.acknowledgeEscalation}</Text>
                </Pressable>
              </FxListCard>
            ) : null}
          </>
        ) : null}
      </ScrollView>

      <View
        style={{
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
          paddingVertical: MOBILE_V2_SPACING["2xl"],
          rowGap: MOBILE_V2_SPACING.md,
          borderTopWidth: 1,
          borderTopColor: t.border,
          backgroundColor: t.surface,
        }}
      >
        <FxButton
          theme={t}
          variant="primary"
          full
          size="lg"
          disabled={!canSubmit}
          onPress={() => {
            if (reason !== null && canSubmit) props.onSubmit(reason, { note: hasNote ? note.trim() : null, escalateAcknowledged });
          }}
        >
          {reason === null
            ? pod.pickReason
            : pod.submitFail.replace("{reason}", () => resolveMobileV2PodFailReasonLabel(reason, props.strings))}
        </FxButton>
        {gate !== null && !gate.canSubmit ? (
          <StatusText politeness="polite" style={{ ...subStyle, color: t.warning, textAlign: "center" }}>
            {pod.missing.replace("{items}", () =>
              formatFieldOpsList(gate.missing.map((item) => pod[MISSING_KEY[item]]), props.strings))}
          </StatusText>
        ) : null}
        <FxButton theme={t} variant="ghost" full size="md" onPress={props.onClose}>
          {pod.cancelBackToDelivery}
        </FxButton>
      </View>
    </>
  );
}
