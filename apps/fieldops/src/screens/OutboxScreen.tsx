import * as React from "react";
import { Pressable, Text as NativeText, type PressableProps, type StyleProp, type TextStyle } from "react-native";
import { EmptyState } from "../components/EmptyState";
import { getFieldOpsStrings, resolveDirectionForLocale, resolveLocaleCode } from "../i18n";
import { IllustrationOutboxClear } from "../illustrations";
import { createFieldOpsText } from "../mobile-v2-text";
import { useOptionalMobileV2Theme } from "../mobile-v2-theme-context";
import { hasDeadEntries, OUTBOX_EMPTY_STATE_DESCRIPTION, OUTBOX_EMPTY_STATE_TITLE } from "./outbox-screen-helpers";

const Text = createFieldOpsText(NativeText);

export function OutboxEmptyState({
  title,
  description,
  locale,
}: { title?: string; description?: string; locale?: string }) {
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = locale ?? themeCtx?.locale ?? "en";
  const resolvedLocale = resolveLocaleCode(displayLocale);
  const copy = getFieldOpsStrings(resolvedLocale).outbox;
  const resolvedTitle = title ?? (resolvedLocale === "ar" ? copy.emptyTitle : OUTBOX_EMPTY_STATE_TITLE);
  const resolvedDescription =
    description ?? (resolvedLocale === "ar" ? copy.emptyDescription : OUTBOX_EMPTY_STATE_DESCRIPTION);
  return (
    <EmptyState
      title={resolvedTitle}
      description={resolvedDescription}
      icon={<IllustrationOutboxClear size={96} />}
      testID="mobile-outbox-empty-state"
    />
  );
}

export function OutboxClearDeadButton({
  entries,
  onPress,
  label,
  locale,
  accessibility,
  style,
  textStyle,
}: {
  entries: Parameters<typeof hasDeadEntries>[0];
  onPress: () => void;
  label?: string;
  locale?: string;
  accessibility: Pick<PressableProps, "accessibilityHint" | "accessibilityRole" | "accessibilityState">;
  style: PressableProps["style"];
  textStyle: StyleProp<TextStyle>;
}) {
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = locale ?? themeCtx?.locale ?? "en";
  const resolvedLocale = resolveLocaleCode(displayLocale);
  const copy = getFieldOpsStrings(resolvedLocale).outbox;
  const writingDirection = resolveDirectionForLocale(resolvedLocale);
  const showClearDead = hasDeadEntries(entries);
  return (
    <>{showClearDead ? (
      <Pressable onPress={onPress} {...accessibility} disabled={accessibility.accessibilityState?.disabled} style={style}>
        <Text style={[textStyle, { writingDirection }]}>{label ?? copy.clearDead}</Text>
      </Pressable>
    ) : null}</>
  );
}
