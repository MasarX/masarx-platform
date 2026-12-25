// Mobile V2 Lookup screen — pixel-faithful port of design source
// flow-network.jsx ScrLookup. Universal shipment search with scan
// affordance + recent lookups + cross-domain match rendering.

import * as React from "react";
import { ScrollView, Text as NativeText, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import { formatRelativeAge } from "./mobile-outbox-aging";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { FxCard, FxChip, FxCol, FxListCard, FxListRow, FxSearchBar, FxSectionHead } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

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

function formatMatchCount(
  count: number,
  displayLocale: string,
  copy: FieldOpsStrings["lookupScreen"],
): string {
  const template = selectFieldOpsPluralForm(
    copy,
    "matches",
    displayLocale,
    count,
  );
  return formatFieldOpsTemplate(
    template,
    { count: formatMobileV2Number(count, displayLocale) },
    displayLocale,
  );
}

export function MobileV2LookupScreen(props: MobileV2LookupScreenProps): React.ReactElement {
  const { theme } = props;
  const themeCtx = useOptionalMobileV2Theme();
  const displayLocale = props.locale ?? themeCtx?.locale ?? "en";
  const locale = resolveLocaleCode(displayLocale);
  const copy = getStrings(locale).lookupScreen;
  const writingDirection = resolveDirectionForLocale(locale);
  const trimmed = props.query.trim().toLowerCase();

  const matches = React.useMemo(() => {
    if (trimmed.length === 0) return [] as ReadonlyArray<MobileV2LookupRecord>;
    return props.records
      .filter((r) => `${r.id} ${r.parcel} ${r.customer} ${r.area}`.toLowerCase().includes(trimmed))
      .slice(0, 10);
  }, [props.records, trimmed]);

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={{ padding: MOBILE_V2_SPACING["4xl"], rowGap: MOBILE_V2_SPACING["2xl"], paddingBottom: 96 }}>
        <FxSearchBar
          theme={theme}
          value={props.query}
          onChangeText={props.onQueryChange}
          placeholder={copy.searchPlaceholder}
          accessibilityLabel={copy.searchA11y}
          scanLabel={copy.scanLabel}
          scanAccessibilityLabel={copy.scanLabel}
          onScan={props.onScanPress}
        />

        {trimmed.length === 0 ? (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <FxSectionHead theme={theme} label={copy.recentHeading} />
            {props.recent.length === 0 ? (
              <FxCard theme={theme} style={{ alignItems: "center", rowGap: MOBILE_V2_SPACING.lg }}>
                <FxIcon name="search" size={28} color={theme.muted} />
                <Text style={{ color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS, fontSize: MOBILE_V2_TYPE_SIZES.body, textAlign: "center", writingDirection }}>
                  {copy.emptyRecent}
                </Text>
              </FxCard>
            ) : (
              <FxListCard theme={theme}>
                {props.recent.map((r) => (
                  <FxListRow
                    key={r.wb}
                    theme={theme}
                    icon="package"
                    title={r.wb}
                    titleMono
                    sub={formatFieldOpsTemplate(copy.metaPair, { primary: r.customer, secondary: r.stage }, displayLocale)}
                    right={
                      <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS }}>
                        {timeSince(r.atIso, displayLocale, props.timeZone)}
                      </Text>
                    }
                    accessibilityLabel={formatFieldOpsTemplate(copy.openRecentA11y, { wb: r.wb }, displayLocale)}
                    onPress={props.onOpenRecent !== undefined ? () => props.onOpenRecent!(r) : undefined}
                  />
                ))}
              </FxListCard>
            )}
          </FxCol>
        ) : (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <FxSectionHead theme={theme} label={formatMatchCount(matches.length, displayLocale, copy)} />
            {matches.length === 0 ? (
              <FxCard theme={theme}>
                <Text style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: theme.muted, fontFamily: MOBILE_V2_FONT_SANS, textAlign: "center", writingDirection }}>
                  {formatFieldOpsTemplate(copy.noMatches, { query: props.query }, displayLocale)}
                </Text>
              </FxCard>
            ) : (
              <FxListCard theme={theme}>
                {matches.map((m) => (
                  <FxListRow
                    key={m.id}
                    theme={theme}
                    icon={m.kind === "pickup" ? "package" : "pin"}
                    tone={m.kind === "pickup" ? "info" : "accent"}
                    title={m.parcel}
                    titleMono
                    sub={formatFieldOpsTemplate(copy.metaPair, { primary: m.customer, secondary: m.area }, displayLocale)}
                    right={<FxChip theme={theme} tone="neutral">{m.kind === "pickup" ? copy.kindPickup : copy.kindStop}</FxChip>}
                    chevron
                    accessibilityLabel={formatFieldOpsTemplate(copy.openMatchA11y, { parcel: m.parcel, customer: m.customer }, displayLocale)}
                    onPress={() => props.onOpenRecord(m)}
                  />
                ))}
              </FxListCard>
            )}
          </FxCol>
        )}
      </ScrollView>
    </View>
  );
}
