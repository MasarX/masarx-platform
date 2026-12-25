// One bay: how full it is, the last parcels scanned in, and the actions that
// fill it, empty it or close it.

import * as React from "react";
import { type StyleProp, type ViewStyle } from "react-native";

import {
  formatFieldOpsTemplate,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import {
  HkFigure,
  HkLabel,
  HkList,
  HkRing,
  HkRow,
  HkScreen,
  HkTile,
  HkText as Text,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { formatMobileV2Bay, formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxButton } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2BayDetailInduction {
  readonly id: string;
  readonly parcel: string;
  readonly dest: string;
  /** Milliseconds since induction. Displayed as localized seconds. */
  readonly ageMs: number;
}

export interface MobileV2BayDetailScreenProps {
  readonly theme: MobileV2Theme;
  readonly bayId: string;
  readonly bayLabel: string;
  readonly routeId: string | null;
  readonly transfer: boolean;
  readonly exception: boolean;
  readonly count: number;
  /** Null when the warehouse has not set a size for this bay. */
  readonly capacity: number | null;
  readonly recent: ReadonlyArray<MobileV2BayDetailInduction>;
  readonly locale?: string;
  readonly onContinue?: () => void;
  readonly onSealBay?: () => void;
  readonly sealDisabled?: boolean;
  readonly onMoveParcels?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

function formatAge(ageMs: number, displayLocale: string, strings: FieldOpsStrings): string {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  const [template, key, value] =
    seconds < 60
      ? [strings.bayDetailScreen.ageSeconds, "seconds", seconds] as const
      : seconds < 3600
        ? [strings.holdQueueScreen.minutesOnHold, "minutes", Math.floor(seconds / 60)] as const
        : [strings.holdQueueScreen.hoursOnHold, "hours", Math.floor(seconds / 3600)] as const;
  return formatFieldOpsTemplate(template, { [key]: formatMobileV2Number(value, displayLocale) }, displayLocale);
}

export function MobileV2BayDetailScreen(
  props: MobileV2BayDetailScreenProps,
): React.ReactElement {
  const { theme, capacity } = props;
  const { locale, strings, num, fill } = useHkLocale(props.locale);
  const copy = strings.bayDetailScreen;
  const bay = formatMobileV2Bay(props.bayId, locale);
  const pct =
    capacity !== null && capacity > 0
      ? Math.max(0, Math.min(100, Math.round((props.count / capacity) * 100)))
      : 0;
  const spaces = capacity === null ? 0 : Math.max(0, capacity - props.count);

  return (
    <HkScreen
      theme={theme}
      locale={props.locale}
      style={props.style}
      footer={(
        <>
          <FxButton theme={theme} variant="primary" size="lg" full icon="scan" onPress={props.onContinue}>
            {fill(copy.continueInduction, { bay })}
          </FxButton>
          <FxButton
            theme={theme}
            variant="soft"
            size="lg"
            full
            icon="lock"
            onPress={props.onSealBay}
            disabled={props.sealDisabled}
            accessibilityLabel={fill(copy.sealBayA11y, { bay })}
          >
            {copy.sealBay}
          </FxButton>
        </>
      )}
    >
      <HkFigure
        theme={theme}
        label={copy.inductedIntoBay}
        value={num(props.count)}
        total={capacity === null ? undefined : num(capacity)}
        sub={capacity === null
          ? copy.noCapacity
          : fill(selectFieldOpsPluralForm(copy, "slotsRemaining", locale, spaces), { count: num(spaces) })}
        right={capacity === null ? undefined : <HkRing theme={theme} pct={pct} label={`${num(pct)}%`} />}
      />
      <HkLabel theme={theme}>{copy.recentInductionsHeading}</HkLabel>
      <HkList theme={theme}>
        {props.recent.length === 0 ? (
          <HkRow theme={theme} title={copy.emptyRecent} titleTone="muted" />
        ) : props.recent.map((r) => (
          <HkRow
            key={r.id}
            theme={theme}
            lead={<HkTile theme={theme} icon="package" />}
            title={r.parcel}
            code
            sub={r.dest}
            right={<Text style={hkText(theme).sub}>{formatAge(r.ageMs, locale, strings)}</Text>}
          />
        ))}
      </HkList>
      {props.onMoveParcels === undefined || props.recent.length === 0 ? null : (
        <FxButton theme={theme} variant="soft" full icon="split" onPress={props.onMoveParcels}>
          {copy.moveParcels}
        </FxButton>
      )}
    </HkScreen>
  );
}
