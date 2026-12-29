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
import { AkFooter, AkGroup, AkRow, AkTile, akText } from "./mobile-v2-account-kit";
import { FxButton, FxLtrText } from "./mobile-v2-primitives";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import { MOBILE_V2_FONT_MONO, MOBILE_V2_FONT_SANS, MOBILE_V2_TYPE_WEIGHTS, type MobileV2Theme } from "./mobile-v2-themes";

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
  const text = akText(theme, writingDirection);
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
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView
        contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 36, paddingBottom: 24, rowGap: 12 }}
        keyboardShouldPersistTaps="handled"
      >
        <View style={{ rowGap: 8, marginBottom: 8 }}>
          <Text
            accessibilityRole="header"
            style={{ ...text.title, fontSize: 24, lineHeight: 32, fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold }}
          >
            {headingText}
          </Text>
          <Text style={{ ...text.sub, fontSize: 14, lineHeight: 20 }}>{subtitleText}</Text>
        </View>
        {availableRoles.map((r) => {
          const on = r.id === selectedRoleId;
          return (
            <Pressable
              key={r.id}
              onPress={() => props.onSelect(r.id)}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              aria-checked={on}
              accessibilityLabel={formatFieldOpsTemplate(
                copy.roleOptionA11y,
                { title: r.title, sub: r.sub },
                displayLocale,
              )}
            >
              <AkGroup theme={theme} accent={on}>
                <AkRow
                  theme={theme}
                  dir={writingDirection}
                  leading={<AkTile theme={theme} size={44} icon={r.icon} tone="accent" />}
                  title={r.title}
                  sub={r.sub}
                  chevron
                  style={{ minHeight: 76 }}
                />
              </AkGroup>
            </Pressable>
          );
        })}
      </ScrollView>

      <AkFooter theme={theme}>
        {props.errorMessage ? (
          <StatusText politeness="assertive" style={{ ...text.sub, color: theme.danger, textAlign: "auto" }}>
            {props.errorMessage}
          </StatusText>
        ) : null}
        <FxButton
          theme={theme}
          variant={valid ? "primary" : "soft"}
          full
          size="lg"
          iconRight="chevron-right"
          disabled={!valid}
          onPress={() => valid && props.onStart()}
          accessibilityLabel={props.busy === true ? copy.saving : startCtaText}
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
          >
            {getStrings(locale).more.signOut}
          </FxButton>
        ) : null}
        {props.displayName.length > 0 ? (
          <Text style={{ ...text.sub, textAlign: "center", fontFamily: MOBILE_V2_FONT_SANS }}>
            {isolateFieldOpsValue(props.displayName, displayLocale)}{" "}
            <FxLtrText style={{ color: theme.muted, fontFamily: MOBILE_V2_FONT_MONO, fontSize: 13 }}>
              {props.employeeId}
            </FxLtrText>
          </Text>
        ) : null}
      </AkFooter>
    </View>
  );
}
