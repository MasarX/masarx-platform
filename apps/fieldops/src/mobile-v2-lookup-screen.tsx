// Mobile V2 Lookup screen — pixel-faithful port of design source
// flow-network.jsx ScrLookup. Universal shipment search with scan
// affordance + recent lookups + cross-domain match rendering.

import * as React from "react";
import { Pressable, ScrollView, StyleSheet, Text as NativeText, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import { formatRelativeAge } from "./mobile-outbox-aging";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";

import {
  formatFieldOpsTemplate,
  getStrings,
  resolveDirectionForLocale,
  resolveLocaleCode,
  selectFieldOpsPluralCategory,
  type FieldOpsStrings,
} from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { FxCard, FxChip, FxCol, FxLtrText, FxRow } from "./mobile-v2-primitives";
import { useOptionalMobileV2Theme } from "./mobile-v2-theme-context";
import {
  MOBILE_V2_FONT_MONO,
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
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
  const category = selectFieldOpsPluralCategory(displayLocale, count);
  const template =
    category === "zero"
      ? copy.matchesZero
      : category === "one"
        ? copy.matchesOne
        : category === "two"
          ? copy.matchesTwo
          : category === "few"
            ? copy.matchesFew
            : category === "many"
              ? copy.matchesMany
              : copy.matchesOther;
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
  const textAlign = writingDirection === "rtl" ? "right" : "left";
  const trimmed = props.query.trim().toLowerCase();

  const matches = React.useMemo(() => {
    if (trimmed.length === 0) return [] as ReadonlyArray<MobileV2LookupRecord>;
    return props.records
      .filter((r) => `${r.id} ${r.parcel} ${r.customer} ${r.area}`.toLowerCase().includes(trimmed))
      .slice(0, 10);
  }, [props.records, trimmed]);

  return (
    <View style={[{ flex: 1, backgroundColor: theme.bg }, props.style]}>
      <ScrollView contentContainerStyle={{ padding: MOBILE_V2_SPACING["3xl"], rowGap: MOBILE_V2_SPACING["3xl"], paddingBottom: 96 }}>
        {/* Search bar with inline yellow Scan label button */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: theme.surfaceAlt,
            borderColor: theme.border,
            borderWidth: 1,
            borderRadius: MOBILE_V2_RADII.button,
            paddingStart: MOBILE_V2_SPACING["2xl"],
            columnGap: MOBILE_V2_SPACING.lg,
            overflow: "hidden",
          }}
        >
          <FxIcon name="search" size={16} color={theme.muted} />
          <TextInput
            value={props.query}
            onChangeText={props.onQueryChange}
            placeholder={copy.searchPlaceholder}
            placeholderTextColor={theme.muted}
            autoCapitalize="characters"
            autoCorrect={false}
            returnKeyType="search"
            clearButtonMode="while-editing"
            accessibilityLabel={copy.searchA11y}
            style={{
              flex: 1,
              paddingVertical: MOBILE_V2_SPACING["2xl"],
              color: theme.ink,
              fontFamily: MOBILE_V2_FONT_SANS,
              fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
              writingDirection,
              textAlign,
            }}
          />
          <Pressable
            onPress={props.onScanPress}
            accessibilityRole="button"
            accessibilityLabel={copy.scanLabel}
            style={{
              backgroundColor: theme.accent,
              paddingHorizontal: MOBILE_V2_SPACING["2xl"],
              paddingVertical: MOBILE_V2_SPACING.lg,
              alignItems: "center",
              justifyContent: "center",
              flexDirection: "row",
              columnGap: MOBILE_V2_SPACING.sm,
            }}
          >
            <FxIcon name="scan" size={14} color={theme.accentInk} />
            <Text
              style={{
                color: theme.accentInk,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: MOBILE_V2_TYPE_SIZES.chip,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                writingDirection,
              }}
            >
              {copy.scanLabel}
            </Text>
          </Pressable>
        </View>

        {trimmed.length === 0 ? (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <Text
              style={{
                fontSize: 10,
                color: theme.muted,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                letterSpacing: 0.8,
                textTransform: "uppercase",
                fontFamily: MOBILE_V2_FONT_SANS,
                paddingHorizontal: MOBILE_V2_SPACING.xs,
                writingDirection,
                textAlign,
              }}
            >
              {copy.recentHeading}
            </Text>
            <FxCard theme={theme} padding={0}>
              {props.recent.length === 0 ? (
                <View style={{ padding: MOBILE_V2_SPACING["4xl"], alignItems: "center" }}>
                  <FxIcon name="search" size={28} color={theme.mutedSoft} />
                  <Text
                    style={{
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      marginTop: MOBILE_V2_SPACING.lg,
                      writingDirection,
                      textAlign: "center",
                    }}
                  >
                    {copy.emptyRecent}
                  </Text>
                </View>
              ) : (
                props.recent.map((r, idx) => (
                  <Pressable
                    key={r.wb}
                    onPress={props.onOpenRecent !== undefined ? () => props.onOpenRecent!(r) : undefined}
                    accessibilityRole="button"
                    accessibilityLabel={formatFieldOpsTemplate(copy.openRecentA11y, { wb: r.wb }, displayLocale)}
                  >
                    <FxRow
                      gap={MOBILE_V2_SPACING.lg}
                      align="center"
                      style={{
                        paddingHorizontal: MOBILE_V2_SPACING["3xl"],
                        paddingVertical: MOBILE_V2_SPACING.xl,
                        borderBottomColor: theme.border,
                        borderBottomWidth: idx === props.recent.length - 1 ? 0 : StyleSheet.hairlineWidth,
                      }}
                    >
                      <View
                        style={{
                          width: 32,
                          height: 32,
                          borderRadius: 9,
                          backgroundColor: theme.surfaceAlt,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <FxIcon name="package" size={16} color={theme.ink} />
                      </View>
                      <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                        <FxLtrText
                          style={{
                            fontSize: 12.5,
                            fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                            color: theme.ink,
                            fontFamily: MOBILE_V2_FONT_MONO,
                            alignSelf: "flex-start",
                          }}
                        >
                          {r.wb}
                        </FxLtrText>
                        <Text
                          style={{
                            fontSize: 11,
                            color: theme.muted,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                            textAlign,
                          }}
                          numberOfLines={1}
                        >
                          {formatFieldOpsTemplate(
                            copy.metaPair,
                            { primary: r.customer, secondary: r.stage },
                            displayLocale,
                          )}
                        </Text>
                      </FxCol>
                      <Text
                        style={{
                          fontSize: 10.5,
                          color: theme.muted,
                          fontFamily: MOBILE_V2_FONT_MONO,
                          writingDirection,
                        }}
                      >
                        {timeSince(r.atIso, displayLocale, props.timeZone)}
                      </Text>
                    </FxRow>
                  </Pressable>
                ))
              )}
            </FxCard>
          </FxCol>
        ) : (
          <FxCol gap={MOBILE_V2_SPACING.lg}>
            <Text
              style={{
                fontSize: 10,
                color: theme.muted,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                letterSpacing: 0.8,
                textTransform: "uppercase",
                fontFamily: MOBILE_V2_FONT_SANS,
                paddingHorizontal: MOBILE_V2_SPACING.xs,
                writingDirection,
                textAlign,
              }}
            >
              {formatMatchCount(matches.length, displayLocale, copy)}
            </Text>
            <FxCard theme={theme} padding={0}>
              {matches.length === 0 ? (
                <View style={{ padding: MOBILE_V2_SPACING["4xl"], alignItems: "center" }}>
                  <Text
                    style={{
                      fontSize: 12,
                      color: theme.muted,
                      fontFamily: MOBILE_V2_FONT_SANS,
                      writingDirection,
                      textAlign: "center",
                    }}
                  >
                    {formatFieldOpsTemplate(copy.noMatches, { query: props.query }, displayLocale)}
                  </Text>
                </View>
              ) : (
                matches.map((m, idx) => (
                  <Pressable
                    key={m.id}
                    onPress={() => props.onOpenRecord(m)}
                    accessibilityRole="button"
                    accessibilityLabel={formatFieldOpsTemplate(
                      copy.openMatchA11y,
                      { parcel: m.parcel, customer: m.customer },
                      displayLocale,
                    )}
                  >
                    <FxRow
                      gap={MOBILE_V2_SPACING.lg}
                      align="center"
                      style={{
                        paddingHorizontal: MOBILE_V2_SPACING["3xl"],
                        paddingVertical: MOBILE_V2_SPACING.xl,
                        borderBottomColor: theme.border,
                        borderBottomWidth: idx === matches.length - 1 ? 0 : StyleSheet.hairlineWidth,
                      }}
                    >
                      <View
                        style={{
                          width: 32,
                          height: 32,
                          borderRadius: 9,
                          backgroundColor: m.kind === "pickup" ? theme.infoSoft : theme.accentSoft,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <FxIcon
                          name={m.kind === "pickup" ? "package" : "pin"}
                          size={15}
                          color={m.kind === "pickup" ? theme.info : theme.accent}
                        />
                      </View>
                      <FxCol gap={2} style={{ flex: 1, minWidth: 0 }}>
                        <FxRow gap={MOBILE_V2_SPACING.md}>
                          <FxLtrText
                            style={{
                              fontSize: 12.5,
                              fontWeight: MOBILE_V2_TYPE_WEIGHTS.bold,
                              color: theme.ink,
                              fontFamily: MOBILE_V2_FONT_MONO,
                            }}
                          >
                            {m.parcel}
                          </FxLtrText>
                          <FxChip theme={theme} tone="neutral" dense>
                            {m.kind === "pickup" ? copy.kindPickup : copy.kindStop}
                          </FxChip>
                        </FxRow>
                        <Text
                          style={{
                            fontSize: 11,
                            color: theme.muted,
                            fontFamily: MOBILE_V2_FONT_SANS,
                            writingDirection,
                            textAlign,
                          }}
                          numberOfLines={1}
                        >
                          {formatFieldOpsTemplate(
                            copy.metaPair,
                            { primary: m.customer, secondary: m.area },
                            displayLocale,
                          )}
                        </Text>
                      </FxCol>
                      <FxIcon name="chevron-right" size={16} color={theme.muted} />
                    </FxRow>
                  </Pressable>
                ))
              )}
            </FxCard>
          </FxCol>
        )}
      </ScrollView>
    </View>
  );
}
