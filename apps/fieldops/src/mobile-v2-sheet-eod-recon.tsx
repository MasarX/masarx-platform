// End of day count: what was counted against what was expected, one row per
// kind of parcel, and the button that sends the count.

import * as React from "react";
import type { StyleProp, ViewStyle } from "react-native";

import { selectFieldOpsPluralForm } from "./i18n";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import {
  HkBody,
  HkList,
  HkNote,
  HkRow,
  HkTile,
  hkSoft,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { StatusText } from "./mobile-status-announcement";
import { FxButton, FxLtrText } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

/** Reconciliation outcome tone for one inventory line. */
export type MobileV2EODReconTone = "success" | "warning" | "danger";

export interface MobileV2EODReconRow {
  readonly id: string;
  /** Category label, e.g. "Inbound received". */
  readonly label: string;
  /** Actual reconciled count. */
  readonly count: number;
  /** Expected count for the category. */
  readonly expected: number;
  /** Tone — resolved by the orchestrator (count===expected is not always
   *  "success": a damage-hold category expects 0, so any count is danger). */
  readonly tone: MobileV2EODReconTone;
}

export interface MobileV2EODReconSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  /** Inventory reconciliation lines. Resolved from `mobile_loader_eod_v1`
   *  in production — never hardcoded inside the sheet. */
  readonly rows: ReadonlyArray<MobileV2EODReconRow>;
  /** Sign-off action — wired by the host to the EOD recon write path. */
  readonly onConfirm: () => void;
  readonly isBusy?: boolean;
  /** Shown in place of the rows while they load or when they cannot. */
  readonly statusMessage?: string;
  readonly errorMessage?: string;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

const TONE_ICON = { success: "check", warning: "alert", danger: "x" } as const;

export function MobileV2EODReconSheet(
  props: MobileV2EODReconSheetProps,
): React.ReactElement {
  const { theme, rows } = props;
  const { locale, strings, num, fill, direction } = useHkLocale(props.locale);
  const copy = strings.eodReconSheet;
  const text = hkText(theme);
  const differences = rows.filter((r) => r.count !== r.expected).length;
  const subtitle = rows.length === 0
    ? undefined
    : differences === 0
      ? copy.subtitleClear
      : fill(selectFieldOpsPluralForm(copy, "subtitleDifferences", locale, differences), { count: num(differences) });

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={subtitle}
      style={props.style}
      primary={
        <FxButton
          theme={theme}
          variant="success"
          full
          size="lg"
          icon="check"
          onPress={props.onConfirm}
          disabled={props.isBusy === true || props.statusMessage !== undefined}
          accessibilityLabel={copy.submitA11y}
        >
          {copy.submitCta}
        </FxButton>
      }
    >
      <HkBody locale={props.locale}>
        {props.errorMessage !== undefined ? (
          <StatusText politeness="assertive" style={{ ...text.sub, color: theme.danger, writingDirection: direction }}>
            {props.errorMessage}
          </StatusText>
        ) : null}
        {props.statusMessage !== undefined ? (
          <StatusText politeness="polite" style={{ ...text.sub, writingDirection: direction }}>
            {props.statusMessage}
          </StatusText>
        ) : null}
        {rows.length === 0 ? null : (
          <HkList theme={theme}>
            {rows.map((row) => (
              <HkRow
                key={row.id}
                theme={theme}
                lead={<HkTile theme={theme} icon={TONE_ICON[row.tone]} tone={row.tone} />}
                title={row.label}
                right={(
                  <FxLtrText style={{ ...text.value, color: row.tone === "success" ? theme.ink : hkSoft(theme, row.tone).ink }}>
                    {`${num(row.count)} / ${num(row.expected)}`}
                  </FxLtrText>
                )}
              />
            ))}
          </HkList>
        )}
        {differences === 0 ? null : <HkNote theme={theme} tone="neutral" icon="info">{copy.varianceHint}</HkNote>}
      </HkBody>
    </MobileV2BottomSheet>
  );
}
