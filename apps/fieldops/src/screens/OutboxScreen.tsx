import * as React from "react";
import { Pressable, Text as NativeText, type PressableProps, type StyleProp, type TextStyle } from "react-native";
import { EmptyState } from "../components/EmptyState";
import { getFieldOpsStrings, resolveFieldOpsTextDirection, resolveLocaleCode } from "../i18n";
import { IllustrationOutboxClear } from "../illustrations";
import { createFieldOpsText } from "../mobile-v2-text";
import { useOptionalMobileV2Theme } from "../mobile-v2-theme-context";
import { hasDeadEntries } from "./outbox-screen-helpers";

const Text = createFieldOpsText(NativeText);

/** Empty outbox copy comes from the catalog in every language; `locale` falls back to the Mobile V2 theme locale. */
export function OutboxEmptyState({ locale }: { locale?: string }) {
  const themeCtx = useOptionalMobileV2Theme();
  const copy = getFieldOpsStrings(resolveLocaleCode(locale ?? themeCtx?.locale)).outbox;
  return (
    <EmptyState
      title={copy.emptyTitle}
      description={copy.emptyDescription}
      icon={<IllustrationOutboxClear size={96} />}
      testID="mobile-outbox-empty-state"
    />
  );
}

export function OutboxClearDeadButton({
  entries,
  onPress,
  locale,
  accessibility,
  style,
  textStyle,
}: {
  entries: Parameters<typeof hasDeadEntries>[0];
  onPress: () => void;
  locale?: string;
  accessibility: Pick<PressableProps, "accessibilityHint" | "accessibilityRole" | "accessibilityState">;
  style: PressableProps["style"];
  textStyle: StyleProp<TextStyle>;
}) {
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = locale ?? themeCtx?.locale;
  const copy = getFieldOpsStrings(resolveLocaleCode(displayLocale)).outbox;
  // An unknown locale sets no direction, so the label's own script decides.
  const textDirection = resolveFieldOpsTextDirection(displayLocale);
  const showClearDead = hasDeadEntries(entries);
  return (
    <>{showClearDead ? (
      <Pressable onPress={onPress} {...accessibility} disabled={accessibility.accessibilityState?.disabled} style={style}>
        <Text style={[textStyle, textDirection.direction]}>{copy.clearDead}</Text>
      </Pressable>
    ) : null}</>
  );
}
