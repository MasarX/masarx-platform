// Driver inbox: the replies dispatch sent to this user, newest first, with
// read state kept on the server (see mobile-v2-driver-comms.ts).

import * as React from "react";
import { FlatList, Pressable, Text as NativeText, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
} from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import {
  AK_SCREEN,
  AkFooter,
  AkRow,
  AkTile,
  akText,
} from "./mobile-v2-account-kit";
import { FxButton, FxIconButton } from "./mobile-v2-primitives";
import { formatRelativeAge } from "./mobile-outbox-aging";
import type { MobileV2Inbox } from "./mobile-v2-driver-comms";
import {
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_FONT_SANS,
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

export function MobileV2InboxScreen(
  props: MobileV2InboxScreenProps,
): React.ReactElement {
  const { theme, inbox } = props;
  const locale = resolveLocaleCode(props.locale);
  const strings = getStrings(locale);
  const copy = strings.inboxScreen;
  const direction = resolveDirectionForLocale(locale);
  const text = akText(theme, direction);
  const unreadIds = inbox.items
    .filter((item) => !item.read)
    .map((item) => item.id);

  const renderItem = React.useCallback(
    ({ item }: { item: MobileV2Inbox["items"][number] }) => {
      const title = locale === "ar" ? item.topicLabelAr : item.topicLabelEn;
      return (
        <Pressable
          onPress={() => props.onMarkRead([item.id])}
          disabled={item.read || props.busy}
          accessibilityRole={item.read ? "text" : "button"}
          accessibilityLabel={`${
            item.read
              ? title
              : formatFieldOpsTemplate(
                  copy.unreadNotificationA11y,
                  { title },
                  props.locale,
                )
          }. ${item.body}`}
        >
          <AkRow
            theme={theme}
            dir={direction}
            leading={
              <AkTile
                theme={theme}
                icon="message"
                tone={item.read ? "neutral" : "info"}
              />
            }
            title={title}
            sub={<Text style={akText(theme).sub}>{item.body}</Text>}
            right={
              <View style={{ alignItems: "flex-end", rowGap: 8 }}>
                <Text style={text.sub}>
                  {formatRelativeAge(
                    Date.now() - item.atMs,
                    props.locale,
                    props.timeZone,
                  )}
                </Text>
                {!item.read ? (
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: theme.accent,
                    }}
                  />
                ) : null}
              </View>
            }
          />
        </Pressable>
      );
    },
    [
      copy.unreadNotificationA11y,
      direction,
      locale,
      props.busy,
      props.locale,
      props.onMarkRead,
      props.timeZone,
      text.sub,
      theme,
    ],
  );
  const header =
    unreadIds.length > 0 ? (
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
    ) : null;
  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <FlatList
        data={inbox.items}
        renderItem={renderItem}
        keyExtractor={(item) => item.id}
        ListHeaderComponent={header}
        ListEmptyComponent={
          <View
            style={{ alignItems: "center", rowGap: 12, paddingVertical: 32 }}
          >
            <AkTile theme={theme} size={48} icon="message" />
            <Text style={{ ...text.sub, textAlign: "center" }}>
              {copy.empty}
            </Text>
          </View>
        }
        contentContainerStyle={{ ...AK_SCREEN, rowGap: 0 }}
        initialNumToRender={12}
        maxToRenderPerBatch={12}
        windowSize={9}
        removeClippedSubviews
      />
      <AkFooter theme={theme}>
        <FxButton
          theme={theme}
          variant="primary"
          size="lg"
          full
          icon="message"
          onPress={props.onMessageDispatch}
        >
          {strings.supportSheet.title}
        </FxButton>
      </AkFooter>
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
          unreadCount > 0
            ? formatFieldOpsTemplate(
                copy.openUnreadA11y,
                { count },
                props.locale,
              )
            : copy.openA11y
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
            style={{
              fontSize: 11,
              lineHeight: 18,
              color: theme.accentInk,
              fontFamily: MOBILE_V2_FONT_SANS,
            }}
          >
            {count}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
