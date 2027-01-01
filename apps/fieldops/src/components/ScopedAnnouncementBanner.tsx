import React from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useScopedAnnouncements } from "../../../shared/use-scoped-announcements";
import { getStrings, resolveLocaleCode } from "../i18n";
import type { MobileV2SupabaseClient } from "../mobile-v2-rpc-hooks";
import { useMobileV2Theme } from "../mobile-v2-theme-context";

export function ScopedAnnouncementBanner({ client, scopeKey }: { client: MobileV2SupabaseClient; scopeKey: string }) {
  const { locale, theme, isHydrated } = useMobileV2Theme();
  const { top } = useSafeAreaInsets();
  const language = resolveLocaleCode(locale);
  const strings = getStrings(language).shell;
  const rtl = language === "ar";
  const { rows, ack } = useScopedAnnouncements("fieldops", scopeKey, () => client);
  const [open, setOpen] = React.useState<string | null>(null);
  if (!isHydrated || !rows?.length) return null;
  return (
    <ScrollView
      style={{ maxHeight: "30%", flexGrow: 0, backgroundColor: theme.bg }}
      contentContainerStyle={{ paddingTop: top, paddingHorizontal: 12, gap: 8 }}
      testID="fieldops-announcement-banners"
    >
      {rows.map((row) => {
        const key = `${row.kind}-${row.id}`;
        const expanded = open === key;
        const borderColor = row.severity === "critical" ? theme.danger : row.severity === "warning" ? theme.warning : theme.info;
        return (
          <View key={key} accessibilityLiveRegion="polite"
            style={{ direction: rtl ? "rtl" : "ltr", borderWidth: 1, borderColor, borderRadius: 12, padding: 12, backgroundColor: theme.surface }}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setOpen(expanded ? null : key)}>
              <Text style={{ fontWeight: "700", color: theme.ink }}>{rtl ? row.title_ar : row.title_en}</Text>
              <Text style={{ color: theme.accent }}>{expanded ? strings.hideDetails : strings.showDetails}</Text>
            </Pressable>
            {expanded && (
              <>
                <Text style={{ color: theme.ink }}>{rtl ? row.body_ar : row.body_en}</Text>
                {row.requires_ack && (
                  <Pressable accessibilityRole="button" disabled={ack.isPending} onPress={() => ack.mutate(row)}>
                    <Text style={{ paddingVertical: 8, fontWeight: "700", color: theme.accent }}>{strings.acknowledge}</Text>
                  </Pressable>
                )}
                {ack.isError && ack.variables === row && <Text accessibilityRole="alert" style={{ color: theme.danger }}>{strings.ackFailed}</Text>}
              </>
            )}
          </View>
        );
      })}
    </ScrollView>
  );
}
