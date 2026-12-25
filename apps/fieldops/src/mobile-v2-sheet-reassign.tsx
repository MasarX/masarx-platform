// Move a stop to another driver: who could take it, why, and the request to
// dispatch. The stop stays with the driver until dispatch approves.

import * as React from "react";
import { TextInput, View, type StyleProp, type ViewStyle } from "react-native";

import { isolateFieldOpsValue, selectFieldOpsPluralForm } from "./i18n";
import { statusAnnouncementProps } from "./mobile-status-announcement";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import {
  HkBody,
  HkLabel,
  HkList,
  HkNote,
  HkRow,
  HkText as Text,
  HkTile,
  hkInput,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { FxButton } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2ReassignCandidate {
  readonly id: string;
  readonly name: string;
  /** Driver code to show; the id is never shown because it can be a raw key. */
  readonly code: string | null;
  /** Extra minutes, free stops and distance; null when the server does not know. */
  readonly etaMin: number | null;
  readonly capacityLeft: number | null;
  readonly distanceKm: number | null;
}

export interface MobileV2ReassignSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly stopRef: string;
  readonly candidates: ReadonlyArray<MobileV2ReassignCandidate>;
  readonly selectedDriverId: string | null;
  readonly reasonText: string;
  readonly onSelectDriver: (id: string) => void;
  readonly onReasonChange: (next: string) => void;
  readonly onConfirm: () => void;
  readonly pending?: boolean;
  readonly errorMessage?: string;
  /** Replaces the default "stop, choose a driver" line. */
  readonly subtitle?: string;
  /** When false, hides the reason-for-reassignment field. Defaults true. */
  readonly showReason?: boolean;
  /** Optional display locale (defaults to theme context locale or "en"). */
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

function initials(name: string): string {
  return name.split(" ").filter(Boolean).map((part) => part[0] ?? "").join("").slice(0, 2).toUpperCase();
}

export function MobileV2ReassignSheet(
  props: MobileV2ReassignSheetProps,
): React.ReactElement {
  const { theme, candidates } = props;
  const { locale, strings, num, fill, direction } = useHkLocale(props.locale);
  const copy = strings.reassignSheet;
  const text = hkText(theme);
  const showReason = props.showReason !== false;
  const ready =
    props.selectedDriverId !== null &&
    (!showReason || props.reasonText.trim().length > 2);
  const about = (d: MobileV2ReassignCandidate): string =>
    [
      d.code !== null && d.code !== d.name ? isolateFieldOpsValue(d.code, locale) : null,
      d.distanceKm === null
        ? null
        : fill(copy.distanceAway, { distance: num(Math.round(d.distanceKm * 10) / 10) }),
      d.capacityLeft === null
        ? null
        : fill(selectFieldOpsPluralForm(copy, "capacity", locale, d.capacityLeft), { count: num(d.capacityLeft) }),
    ].filter((part) => part !== null).join(strings.header.listSeparator);

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={props.subtitle ?? fill(copy.defaultSubtitle, { stopRef: props.stopRef })}
      style={props.style}
      primary={
        <FxButton
          theme={theme}
          variant="primary"
          full
          size="lg"
          icon="user"
          disabled={!ready || props.pending === true}
          onPress={props.onConfirm}
          accessibilityLabel={copy.submitA11y}
        >
          {copy.submitCta}
        </FxButton>
      }
    >
      <HkBody locale={props.locale}>
        {candidates.length === 0 ? null : (
          <HkList theme={theme}>
            {candidates.map((d) => {
              const on = props.selectedDriverId === d.id;
              return (
                <HkRow
                  key={d.id}
                  theme={theme}
                  current={on}
                  lead={<HkTile theme={theme} text={initials(d.name)} round tone={on ? "accent" : "neutral"} />}
                  title={d.name}
                  sub={about(d)}
                  right={d.etaMin === null ? undefined : (
                    <Text style={{ ...text.title, color: theme.info }}>{fill(copy.etaChip, { minutes: num(d.etaMin) })}</Text>
                  )}
                  onPress={() => props.onSelectDriver(d.id)}
                  accessibilityLabel={fill(copy.selectDriverA11y, { name: d.name })}
                  accessibilityState={{ selected: on }}
                />
              );
            })}
          </HkList>
        )}
        {showReason ? (
          <>
            <HkLabel theme={theme}>{copy.reasonHeading}</HkLabel>
            <TextInput
              value={props.reasonText}
              onChangeText={props.onReasonChange}
              placeholder={copy.reasonPlaceholder}
              placeholderTextColor={theme.muted}
              accessibilityLabel={copy.reasonHeading}
              maxLength={2000}
              multiline
              numberOfLines={3}
              style={{ ...hkInput(theme, direction), minHeight: 76, textAlignVertical: "top" }}
            />
          </>
        ) : null}
        {props.errorMessage !== undefined ? (
          <View {...statusAnnouncementProps("assertive")}>
            <Text style={{ ...text.sub, color: theme.danger }}>{props.errorMessage}</Text>
          </View>
        ) : null}
        {showReason ? <HkNote theme={theme} tone="neutral" icon="info">{copy.dispatchApprovalHint}</HkNote> : null}
      </HkBody>
    </MobileV2BottomSheet>
  );
}
