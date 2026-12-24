// Driver inbox: the replies dispatch sent to this user, newest first, with
// read state kept on the server (see mobile-v2-driver-comms.ts).

import * as React from "react";
import { Pressable, ScrollView, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import { formatFieldOpsTemplate, getStrings, resolveDirectionForLocale, resolveLocaleCode } from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton, FxCol, FxIconButton, FxRow } from "./mobile-v2-primitives";
import { FxIcon } from "./mobile-v2-icon";
import { formatRelativeAge } from "./mobile-outbox-aging";
import type { MobileV2Inbox } from "./mobile-v2-driver-comms";
import {
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2InboxScreenProps {
  readonly theme: MobileV2Theme;
  readonly inbox: MobileV2Inbox;
  readonly locale: string;
  /** Organization time zone (`me.timezone`) for dates from 7 days on; UTC when null. */
  readonly timeZone: string | null;
  readonly busy: boolean;
  readonly onMarkRead: (ids: ReadonlyArray<string>) => void;
  readonly onMessageDispatch: () => void;
}

export function MobileV2InboxScreen(props: MobileV2InboxScreenProps): React.ReactElement {
  const { theme, inbox } = props;
  const locale = resolveLocaleCode(props.locale);
  const strings = getStrings(locale);
  const copy = strings.inboxScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const unreadIds = inbox.items.filter((item) => !item.read).map((item) => item.id);

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <ScrollView contentContainerStyle={{ paddingBottom: 96 }}>
        {unreadIds.length > 0 ? (
          <View style={{ padding: MOBILE_V2_SPACING["3xl"] }}>
            <FxButton
              theme={theme}
              variant="ghost"
              full
              icon="check-double"
              disabled={props.busy}
              onPress={() => props.onMarkRead(unreadIds)}
            >
              {copy.markAllRead}
            </FxButton>
          </View>
        ) : null}
        <View style={{ backgroundColor: theme.border, rowGap: 1 }}>
          {inbox.items.map((item) => {
            const title = locale === "ar" ? item.topicLabelAr : item.topicLabelEn;
            return (
              <Pressable
                key={item.id}
                onPress={() => props.onMarkRead([item.id])}
                disabled={item.read || props.busy}
                accessibilityRole={item.read ? "text" : "button"}
                accessibilityLabel={`${item.read
                  ? title
                  : formatFieldOpsTemplate(copy.unreadNotificationA11y, { title }, props.locale)}. ${item.body}`}
                style={{
                  backgroundColor: theme.surface,
                  paddingHorizontal: 16,
                  paddingVertical: 14,
                  flexDirection: "row",
                  alignItems: "flex-start",
                  columnGap: MOBILE_V2_SPACING["2xl"],
                }}
              >
                <View
                  style={{
                    width: 32,
                    height: 32,
                    borderRadius: 9,
                    backgroundColor: item.read ? theme.surfaceAlt : theme.accentSoft,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <FxIcon name="message" size={15} color={item.read ? theme.muted : theme.accent} />
                </View>
                <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                  <FxRow justify="space-between" align="center" gap={MOBILE_V2_SPACING.md}>
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
                        color: theme.ink,
                        fontFamily: MOBILE_V2_FONT_SANS,
                        flex: 1,
                        minWidth: 0,
                        writingDirection,
                      }}
                    >
                      {title}
                    </Text>
                    <Text
                      style={{ fontSize: 11, color: theme.muted, fontFamily: MOBILE_V2_FONT_MONO, writingDirection }}
                    >
                      {formatRelativeAge(Date.now() - item.atMs, props.locale, props.timeZone)}
                    </Text>
                  </FxRow>
                  {/* Dispatch writes in either language, so the body picks its own direction. */}
                  <Text style={{ fontSize: 13, color: theme.ink, fontFamily: MOBILE_V2_FONT_SANS, lineHeight: 19 }}>
                    {item.body}
                  </Text>
                </FxCol>
                {!item.read ? (
                  <View
                    style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.accent, marginTop: 6 }}
                  />
                ) : null}
              </Pressable>
            );
          })}
        </View>
        {inbox.items.length === 0 ? (
          <Text
            style={{
              fontSize: 13,
              color: theme.muted,
              textAlign: "center",
              fontFamily: MOBILE_V2_FONT_SANS,
              padding: MOBILE_V2_SPACING["4xl"],
              writingDirection,
            }}
          >
            {copy.empty}
          </Text>
        ) : null}
        <View style={{ padding: MOBILE_V2_SPACING["3xl"] }}>
          <FxButton theme={theme} variant="primary" full icon="message" onPress={props.onMessageDispatch}>
            {strings.supportSheet.title}
          </FxButton>
        </View>
      </ScrollView>
    </View>
  );
}

/** App-bar bell with the unread count. */
export function MobileV2InboxBell(props: {
  readonly theme: MobileV2Theme;
  readonly unreadCount: number;
  readonly locale: string;
  readonly onPress: () => void;
}): React.ReactElement {
  const { theme, unreadCount } = props;
  const copy = getStrings(resolveLocaleCode(props.locale)).inboxScreen;
  const count = formatMobileV2Number(unreadCount, props.locale);
  return (
    <View>
      <FxIconButton
        testID="mobile-v2-inbox-bell"
        icon="bell"
        iconSize={20}
        slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
        color={theme.ink}
        accessibilityLabel={
          unreadCount > 0 ? formatFieldOpsTemplate(copy.openUnreadA11y, { count }, props.locale) : copy.openA11y
        }
        onPress={props.onPress}
      />
      {unreadCount > 0 ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            top: 2,
            end: 0,
            minWidth: 18,
            paddingHorizontal: 4,
            borderRadius: 9,
            alignItems: "center",
            backgroundColor: theme.accent,
          }}
        >
          <Text
            accessible={false}
            style={{ fontSize: 11, lineHeight: 18, color: theme.accentInk, fontFamily: MOBILE_V2_FONT_SANS }}
          >
            {count}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
