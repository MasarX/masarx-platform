import { Text as NativeText, View, type StyleProp, type TextStyle } from "react-native";
import { StatusChip } from "../components/StatusChip";
import { getStrings, type LocaleCode } from "../i18n";
import { formatFieldOpsDateTime } from "../i18n/format-date-time";
import { createFieldOpsText } from "../mobile-v2-text";

const Text = createFieldOpsText(NativeText);

export function ShiftSummaryScreen({ shift, locale, timeZone, activeLabel, inactiveLabel, openedLabel, textStyle }: {
  shift: { openedAt: string | null } | null;
  locale: LocaleCode;
  timeZone?: string | null;
  activeLabel: string;
  inactiveLabel: string;
  openedLabel: string;
  textStyle?: StyleProp<TextStyle>;
}) {
  const shiftOpenedAt = formatFieldOpsDateTime(shift?.openedAt ?? null, locale, timeZone);
  return (
    <View testID="mobile-driver-shift-status" style={{ gap: 4 }}>
      <StatusChip label={shift ? activeLabel : inactiveLabel} tone={shift ? "success" : "neutral"} />
      {shift?.openedAt ? (
        <Text style={textStyle}>
          {openedLabel.replace("{time}", () => shiftOpenedAt ?? getStrings(locale).shell.unavailable)}
        </Text>
      ) : null}
    </View>
  );
}
