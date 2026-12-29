// #984: who takes the parcel. The delivery steps show the current choice in one
// row; "Change" opens the list from the `delivery_handover_mode` lookup.

import * as React from "react";
import { Pressable, Text as NativeText, View } from "react-native";
import { StatusText } from "./mobile-status-announcement";
import { createFieldOpsText } from "./mobile-v2-text";
import { formatFieldOpsList, type FieldOpsStrings } from "./i18n";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { FxIcon, type MobileV2IconName } from "./mobile-v2-icon";
import { FxButton, FxCard, FxCol, FxIconTile, FxListCard, FxListRow, FxSectionHead } from "./mobile-v2-primitives";
import type { MobileV2PodMethod } from "./mobile-v2-pod-policy";
import type { MobileV2LookupValue } from "./mobile-v2-rpc-hooks";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

function modeIcon(value: string): MobileV2IconName {
  if (/class|desk|reception/.test(value)) return "building";
  if (/safe|neighbo/.test(value)) return "shield";
  if (/locker/.test(value)) return "lock";
  if (/mail/.test(value)) return "message";
  return "user";
}

export function MobileV2PodHandoverCard(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly modes: ReadonlyArray<MobileV2LookupValue>;
  readonly selected: string | null;
  readonly loading: boolean;
  readonly offline: boolean;
  readonly onOpen: () => void;
  readonly onRetry?: () => void;
}): React.ReactElement {
  const t = props.theme;
  const pod = props.strings.pod;
  const current = props.modes.find((mode) => mode.value === props.selected);
  if (props.loading || props.modes.length === 0) {
    return (
      <FxCard theme={t}>
        <FxCol gap={MOBILE_V2_SPACING.md}>
          <FxSectionHead theme={t} label={pod.handoverTitle} style={{ paddingTop: 0 }} />
          {/* One status line that stays mounted from loading to failed, so the change is announced once. */}
          <StatusText
            style={{ fontFamily: MOBILE_V2_FONT_SANS, color: t.muted, fontSize: MOBILE_V2_TYPE_SIZES.body }}
            politeness="polite"
          >
            {props.loading ? pod.handoverLoading : props.offline ? pod.handoverOffline : pod.handoverUnavailable}
          </StatusText>
          {!props.loading && props.onRetry !== undefined ? (
            <FxButton theme={t} variant="ghost" size="md" icon="refresh" onPress={props.onRetry}>
              {pod.handoverRetry}
            </FxButton>
          ) : null}
        </FxCol>
      </FxCard>
    );
  }
  const rowTitle = current?.label ?? pod.handoverTitle;
  const rowSub = current?.description ?? (current === undefined ? pod.handoverGate : undefined);
  const actionLabel = current === undefined ? pod.handoverChoose : pod.handoverChange;
  return (
    <FxListCard theme={t}>
      <Pressable
        testID="mobile-v2-pod-handover"
        onPress={props.onOpen}
        accessibilityRole="button"
      >
        <FxListRow
          theme={t}
          lead={<FxIconTile theme={t} icon={modeIcon(props.selected ?? "")} tone="accent" />}
          title={rowTitle}
          sub={rowSub}
          right={
            <Text
              style={{
                color: t.accent,
                fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              }}
            >
              {actionLabel}
            </Text>
          }
        />
      </Pressable>
    </FxListCard>
  );
}

export function MobileV2PodHandoverSheet(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly visible: boolean;
  readonly modes: ReadonlyArray<MobileV2LookupValue>;
  readonly selected: string | null;
  /** The steps a mode resolves to, by name. */
  readonly stepsFor: (mode: string | null) => ReadonlyArray<MobileV2PodMethod>;
  readonly methodName: (method: MobileV2PodMethod) => string;
  readonly onSelect: (value: string) => void;
  readonly onClose: () => void;
}): React.ReactElement {
  const t = props.theme;
  const pod = props.strings.pod;
  const [draft, setDraft] = React.useState(props.selected);
  React.useEffect(() => {
    if (props.visible) setDraft(props.selected);
  }, [props.visible, props.selected]);
  return (
    <MobileV2BottomSheet
      theme={t}
      visible={props.visible}
      onClose={props.onClose}
      title={pod.handoverTitle}
      subtitle={pod.handoverSubtitle}
      primary={
        <FxButton
          theme={t}
          variant="primary"
          full
          size="lg"
          disabled={draft === null}
          onPress={() => {
            if (draft === null) return;
            props.onSelect(draft);
            props.onClose();
          }}
        >
          {pod.handoverUse}
        </FxButton>
      }
    >
      <FxCol gap={MOBILE_V2_SPACING["2xl"]} style={{ paddingVertical: MOBILE_V2_SPACING["2xl"] }}>
        <View accessibilityRole="radiogroup" accessibilityLabel={pod.handoverTitle}>
          <FxListCard theme={t}>
            {props.modes.map((mode) => {
              const on = mode.value === draft;
              return (
                <Pressable
                  key={mode.value}
                  onPress={() => setDraft(mode.value)}
                  accessibilityRole="radio"
                  accessibilityLabel={[mode.label, mode.description].filter(Boolean).join(", ")}
                  accessibilityState={{ checked: on }}
                  aria-checked={on}
                >
                  <FxListRow
                    theme={t}
                    lead={<FxIconTile theme={t} icon={modeIcon(mode.value)} tone={on ? "accent" : "neutral"} />}
                    title={mode.label}
                    sub={mode.description}
                    selected={on}
                  />
                </Pressable>
              );
            })}
          </FxListCard>
        </View>
        {draft !== null ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              columnGap: MOBILE_V2_SPACING.lg,
              padding: MOBILE_V2_SPACING["2xl"],
              borderRadius: MOBILE_V2_RADII.button,
              backgroundColor: t.surfaceAlt,
            }}
          >
            <FxIcon name="doc" size={18} color={t.muted} />
            <StatusText
              politeness="polite"
              style={{ flex: 1, color: t.ink, fontFamily: MOBILE_V2_FONT_SANS, fontSize: MOBILE_V2_TYPE_SIZES.body }}
            >
              {pod.handoverRequires.replace("{list}", () =>
                formatFieldOpsList(props.stepsFor(draft).map(props.methodName), props.strings))}
            </StatusText>
          </View>
        ) : null}
      </FxCol>
    </MobileV2BottomSheet>
  );
}
