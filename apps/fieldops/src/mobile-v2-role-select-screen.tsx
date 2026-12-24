// Mobile V2 Role Select screen — pixel-faithful port of design source
// flow-auth.jsx ScrRoleSelect. Driver/loader (or both) picker shown
// after login when the account has multiple roles available. Single-
// choice selection (radio behavior) — the chosen role becomes the
// active shift role.
//
// Stateless: parent owns the option list, current selection, and the
// signed-in summary (employee id + display name).

import * as React from "react";
import {
  Pressable,
  ScrollView,
  Text as NativeText,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { StatusText } from "./mobile-status-announcement";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  isolateFieldOpsValue,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "./i18n";
import { FxButton, FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2RoleOption {
  readonly id: string;
  readonly icon: MobileV2IconName;
  readonly title: string;
  readonly sub: string;
}

export interface MobileV2RoleSelectScreenProps {
  readonly theme: MobileV2Theme;
  readonly availableRoles: ReadonlyArray<MobileV2RoleOption>;
  readonly selectedRoleId: string | null;
  /** Display name for the "Continue as <X>" CTA — typically the picked option's title. */
  readonly startCtaLabel?: string;
  /** Signed-in user summary rendered at the bottom: "<Employee ID> · <Name>". */
  readonly employeeId: string;
  readonly displayName: string;
  readonly locale?: string;
  /** The choice is being saved. */
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly onSelect: (id: string) => void;
  readonly onStart: () => void;
  readonly onSignOut?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2RoleSelectScreen(
  props: MobileV2RoleSelectScreenProps,
): React.ReactElement {
  const { theme, availableRoles, selectedRoleId } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).roleSelectScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const valid = selectedRoleId !== null && selectedRoleId.length > 0 && props.busy !== true;
  const multiRole = availableRoles.length > 1;
  const headingText = multiRole ? copy.headingMulti : copy.headingSingle;
  const subtitleText = multiRole ? copy.subtitleMulti : copy.subtitleSingle;
  const selectedOption = availableRoles.find((r) => r.id === selectedRoleId) ?? null;
  const ctaLabel =
    props.startCtaLabel !== undefined && props.startCtaLabel.length > 0
      ? props.startCtaLabel
      : selectedOption?.title ?? availableRoles[0]?.title ?? "";
  const startCtaText =
    ctaLabel.length > 0
      ? formatFieldOpsTemplate(copy.startShiftAs, { role: ctaLabel }, displayLocale)
      : copy.startShift;

  return (
    <View
      style={[
        {
          flex: 1,
          backgroundColor: theme.bg,
          paddingHorizontal: MOBILE_V2_SPACING["6xl"],
          paddingTop: MOBILE_V2_SPACING["6xl"],
          paddingBottom: MOBILE_V2_SPACING["5xl"],
        },
        props.style,
      ]}
    >
      {/* In-body header — design ScrRoleSelect (flow-auth.jsx:165-167)
          renders the title + subtitle inside the screen body, not an
          app bar: 22px/700 heading, -0.4 tracking, 13px muted subtitle. */}
      <Text
        style={{
          fontSize: 22,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
          letterSpacing: -0.4,
          color: theme.ink,
          fontFamily: MOBILE_V2_FONT_SANS,
          writingDirection,
        }}
      >
        {headingText}
      </Text>
      <Text
        style={{
          fontSize: 13,
          color: theme.muted,
          fontFamily: MOBILE_V2_FONT_SANS,
          marginTop: MOBILE_V2_SPACING.sm,
          writingDirection,
        }}
      >
        {subtitleText}
      </Text>
      <ScrollView
        style={{ flex: 1, marginTop: 20 }}
        contentContainerStyle={{ rowGap: MOBILE_V2_SPACING.xl, paddingBottom: MOBILE_V2_SPACING["4xl"] }}
        keyboardShouldPersistTaps="handled"
      >
        {availableRoles.map((r) => {
          const on = r.id === selectedRoleId;
          return (
            <Pressable
              key={r.id}
              onPress={() => props.onSelect(r.id)}
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
              accessibilityLabel={formatFieldOpsTemplate(
                copy.roleOptionA11y,
                { title: r.title, sub: r.sub },
                displayLocale,
              )}
            >
              <FxCard theme={theme} accent={on}>
                <FxRow gap={14}>
                  <View
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: 12,
                      backgroundColor: on ? theme.accent : theme.accentSoft,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FxIcon
                      name={r.icon}
                      size={22}
                      color={on ? theme.accentInk : theme.accent}
                    />
                  </View>
                  <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                    <Text
                      style={{
                        fontSize: 15,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                    >
                      {r.title}
                    </Text>
                    <Text
                      style={{
                        fontSize: 12,
                        color: theme.muted,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        writingDirection,
                      }}
                    >
                      {r.sub}
                    </Text>
                  </FxCol>
                  {on ? (
                    <FxChip theme={theme} tone="accent" dense icon="check">
                      {copy.selected}
                    </FxChip>
                  ) : (
                    <FxIcon name="chevron-right" size={18} color={theme.muted} />
                  )}
                </FxRow>
              </FxCard>
            </Pressable>
          );
        })}
      </ScrollView>

      {props.errorMessage ? (
        <StatusText
          politeness="assertive"
          style={{
            fontSize: 13,
            color: theme.danger,
            fontFamily: MOBILE_V2_FONT_SANS,
            marginBottom: MOBILE_V2_SPACING.xl,
            writingDirection,
          }}
        >
          {props.errorMessage}
        </StatusText>
      ) : null}
      <FxButton
        theme={theme}
        variant={valid ? "primary" : "soft"}
        full
        size="lg"
        iconRight="arrow-right"
        disabled={!valid}
        onPress={() => valid && props.onStart()}
        accessibilityLabel={startCtaText}
      >
        {props.busy === true ? copy.saving : startCtaText}
      </FxButton>
      {props.onSignOut !== undefined ? (
        <FxButton
          theme={theme}
          variant="ghost"
          full
          icon="logout"
          onPress={props.onSignOut}
          accessibilityLabel={getStrings(locale).more.signOut}
          style={{ marginTop: MOBILE_V2_SPACING.md }}
        >
          {getStrings(locale).more.signOut}
        </FxButton>
      ) : null}
      {props.displayName.length > 0 ? (
      <Text
        style={{
          fontSize: 11,
          color: theme.muted,
          fontFamily: MOBILE_V2_FONT_SANS,
          textAlign: "center",
          marginTop: MOBILE_V2_SPACING.xl,
          writingDirection,
        }}
      >
        {copy.signedInAsPrefix}{" "}
        <Text
          style={{
            color: theme.ink,
            fontFamily: MOBILE_V2_FONT_MONO,
            fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            writingDirection,
          }}
        >
          <FxLtrText
            style={{
              color: theme.ink,
              fontFamily: MOBILE_V2_FONT_MONO,
              fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
            }}
          >
            {props.employeeId}
          </FxLtrText>
          {" · "}
          {isolateFieldOpsValue(props.displayName, displayLocale)}
        </Text>
      </Text>
      ) : null}
    </View>
  );
}
