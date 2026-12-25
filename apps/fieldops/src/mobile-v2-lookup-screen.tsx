// Find a shipment: one search field, the matches, or the last ones opened.

import * as React from "react";
import type { StyleProp, ViewStyle } from "react-native";

import { selectFieldOpsPluralForm } from "./i18n";
import { formatRelativeAge } from "./mobile-outbox-aging";
import {
  HkEmpty,
  HkLabel,
  HkList,
  HkRow,
  HkScreen,
  HkSearch,
  HkText as Text,
  HkTile,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { FxChip } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export type MobileV2LookupRecordKind = "stop" | "pickup";

export interface MobileV2LookupRecord {
  readonly id: string;
  readonly kind: MobileV2LookupRecordKind;
  readonly parcel: string;
  readonly customer: string;
  readonly area: string;
  readonly status: string;
}

export interface MobileV2LookupRecent {
  readonly wb: string;
  readonly customer: string;
  readonly stage: string;
  /** ISO timestamp; UI formats the time since it. */
  readonly atIso: string;
}

export interface MobileV2LookupScreenProps {
  readonly theme: MobileV2Theme;
  readonly records: ReadonlyArray<MobileV2LookupRecord>;
  readonly recent: ReadonlyArray<MobileV2LookupRecent>;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly onScanPress?: () => void;
  readonly onOpenRecord: (record: MobileV2LookupRecord) => void;
  readonly onOpenRecent?: (recent: MobileV2LookupRecent) => void;
  /** Display language for labels and recent-lookup ages; falls back to theme locale or English. */
  readonly locale?: string;
  /** Organization time zone (`me.timezone`) for dates from 7 days on; UTC when null. */
  readonly timeZone: string | null;
  readonly style?: StyleProp<ViewStyle>;
}

function timeSince(iso: string, locale: string | undefined, timeZone: string | null | undefined): string {
  const d = Date.parse(iso);
  return Number.isFinite(d) ? formatRelativeAge(Date.now() - d, locale, timeZone) : "—";
}

export function MobileV2LookupScreen(props: MobileV2LookupScreenProps): React.ReactElement {
  const { theme } = props;
  const { locale, strings, num, fill, pair, direction } = useHkLocale(props.locale);
  const copy = strings.lookupScreen;
  const trimmed = props.query.trim().toLowerCase();
  const matches = trimmed === ""
    ? []
    : props.records
        .filter((r) => `${r.id} ${r.parcel} ${r.customer} ${r.area}`.toLowerCase().includes(trimmed))
        .slice(0, 10);

  return (
    <HkScreen theme={theme} locale={props.locale} style={props.style}>
      <HkSearch
        theme={theme}
        value={props.query}
        onChange={props.onQueryChange}
        placeholder={copy.searchPlaceholder}
        accessibilityLabel={copy.searchA11y}
        direction={direction}
        action={props.onScanPress === undefined
          ? undefined
          : { label: copy.scanLabel, accessibilityLabel: copy.scanA11y, onPress: props.onScanPress }}
      />
      {trimmed !== "" ? (
        <>
          <HkLabel theme={theme}>
            {fill(selectFieldOpsPluralForm(copy, "matches", locale, matches.length), { count: num(matches.length) })}
          </HkLabel>
          {matches.length === 0 ? (
            <HkEmpty theme={theme} icon="search" title={fill(copy.noMatches, { query: props.query.trim() })} />
          ) : (
            <HkList theme={theme}>
              {matches.map((m) => (
                <HkRow
                  key={m.id}
                  theme={theme}
                  lead={<HkTile theme={theme} icon={m.kind === "pickup" ? "package" : "pin"} />}
                  title={m.parcel}
                  code
                  badge={<FxChip theme={theme} dense>{m.kind === "pickup" ? copy.kindPickup : copy.kindStop}</FxChip>}
                  sub={pair(m.customer, m.area)}
                  chevron
                  onPress={() => props.onOpenRecord(m)}
                  accessibilityLabel={fill(copy.openMatchA11y, { parcel: m.parcel, customer: m.customer })}
                />
              ))}
            </HkList>
          )}
        </>
      ) : props.recent.length === 0 ? (
        <HkEmpty theme={theme} icon="search" title={copy.emptyRecent} />
      ) : (
        <>
          <HkLabel theme={theme}>{copy.recentHeading}</HkLabel>
          <HkList theme={theme}>
            {props.recent.map((r) => (
              <HkRow
                key={r.wb}
                theme={theme}
                lead={<HkTile theme={theme} icon="package" />}
                title={r.wb}
                code
                sub={pair(r.customer, r.stage)}
                right={<Text style={hkText(theme).sub}>{timeSince(r.atIso, locale, props.timeZone)}</Text>}
                onPress={props.onOpenRecent === undefined ? undefined : () => props.onOpenRecent?.(r)}
                accessibilityLabel={fill(copy.openRecentA11y, { wb: r.wb })}
              />
            ))}
          </HkList>
        </>
      )}
    </HkScreen>
  );
}
