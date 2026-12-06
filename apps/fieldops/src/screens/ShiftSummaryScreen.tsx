import { Text as NativeText, View, type StyleProp, type TextStyle } from "react-native";
import { StatusChip } from "../components/StatusChip";
import { formatFieldOpsDateTime, type LocaleCode } from "../i18n";
import { createFieldOpsText } from "../mobile-v2-text";

const Text = createFieldOpsText(NativeText);

export function ShiftSummaryScreen({ shift, locale, timeZone, activeLabel, inactiveLabel, openedLabel, textStyle }: {
  shift: { openedAt: string | null } | null;
  locale: LocaleCode;
  // Required so a caller cannot drop the display zone and silently show UTC.
  timeZone: string | null | undefined;
  activeLabel: string;
  inactiveLabel: string;
  openedLabel: string;
  textStyle?: StyleProp<TextStyle>;
}) {
  return (
    <View testID="mobile-driver-shift-status" style={{ gap: 4 }}>
      <StatusChip label={shift ? activeLabel : inactiveLabel} tone={shift ? "success" : "neutral"} />
      {shift?.openedAt ? (
        <Text style={textStyle}>
          {openedLabel.replace("{time}", () => formatFieldOpsDateTime(shift?.openedAt, locale, timeZone ?? null))}
        </Text>
      ) : null}
    </View>
  );
}
