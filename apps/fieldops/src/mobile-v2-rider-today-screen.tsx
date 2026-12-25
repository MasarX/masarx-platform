// Rider home: earnings today, the order being delivered and what comes next.

import * as React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

import { selectFieldOpsPluralForm } from "./i18n";
import {
  HkCard,
  HkLabel,
  HkList,
  HkRow,
  HkScreen,
  HkTile,
  HkText as Text,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { formatMobileV2CurrencyCompact, formatMobileV2Eta, resolveMobileV2CurrencySymbol } from "./mobile-v2-ops-helpers";
import { FxButton, FxChip, FxLtrText } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export type MobileV2RiderTicketKind = "food" | "pharmacy" | "parcel";
export type MobileV2RiderTicketStatus = "active" | "queued";

export interface MobileV2RiderTicket {
  readonly id: string;
  readonly kind: MobileV2RiderTicketKind;
  readonly vendor: string;
  readonly pickup: string;
  readonly drop: string;
  readonly payout: number;
  readonly etaMin: number;
  readonly status: MobileV2RiderTicketStatus;
  readonly cod: number;
}

export interface MobileV2RiderTodayScreenProps {
  readonly theme: MobileV2Theme;
  /** Display locale; picks the catalog for every label (English by default). */
  readonly locale?: string;
  /** The route waiting for this rider's answer. */
  readonly assignmentEntry?: React.ReactNode;
  readonly greetingName: string;
  readonly employeeId: string;
  readonly online: boolean;
  readonly earningsToday: number;
  readonly tripsCompleted: number;
  readonly rating: number;
  readonly shiftDuration: string;
  readonly active: MobileV2RiderTicket | null;
  readonly upcoming: ReadonlyArray<MobileV2RiderTicket>;
  /** ISO currency code; amounts show without a currency when it is null or omitted. */
  readonly currency?: string | null;
  readonly onNavigatePickup?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

function resolveKindIcon(kind: MobileV2RiderTicketKind): MobileV2IconName {
  switch (kind) {
    case "food":
      return "package";
    case "pharmacy":
      return "shield";
    case "parcel":
    default:
      return "box";
  }
}

function OrderPoint(props: {
  readonly theme: MobileV2Theme;
  readonly place: string;
  readonly note: string;
  readonly drop?: boolean;
}): React.ReactElement {
  const text = hkText(props.theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", columnGap: 12 }}>
      <View
        style={{
          width: 12,
          height: 12,
          flexShrink: 0,
          borderRadius: props.drop === true ? 3 : 6,
          backgroundColor: props.drop === true ? props.theme.accent : props.theme.success,
        }}
      />
      <View style={{ flex: 1, minWidth: 0, alignItems: "flex-start" }}>
        <Text style={text.title}>{props.place}</Text>
      </View>
      <Text style={text.sub}>{props.note}</Text>
    </View>
  );
}

export function MobileV2RiderTodayScreen(
  props: MobileV2RiderTodayScreenProps,
): React.ReactElement {
  const { theme, active, upcoming } = props;
  const { locale, strings, num, fill } = useHkLocale(props.locale);
  const t = strings.riderToday;
  const text = hkText(theme);
  const currency = props.currency ?? null;
  const symbol = resolveMobileV2CurrencySymbol(currency);
  const shift = /^(\d+)h (\d+)m$/.exec(props.shiftDuration);
  const shiftTime = shift === null ? props.shiftDuration : formatMobileV2Eta(Number(shift[1]) * 60 + Number(shift[2]), locale);
  const kind = (ticket: MobileV2RiderTicket): string => t.kind[ticket.kind] ?? ticket.kind;

  return (
    <HkScreen theme={theme} locale={props.locale} style={props.style}>
      {props.assignmentEntry}
      <HkCard theme={theme}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", columnGap: 10 }}>
          <View style={{ flex: 1, minWidth: 0, rowGap: 5, alignItems: "flex-start" }}>
            <Text style={text.label}>{t.earningsToday}</Text>
            {/* One left-to-right run keeps the amount before the currency sign. */}
            <FxLtrText style={{ ...text.value, fontSize: 32, lineHeight: 40 }}>
              {num(props.earningsToday)}
              {symbol === "" ? null : <Text style={{ color: theme.muted, fontSize: 16 }}>{` ${symbol}`}</Text>}
            </FxLtrText>
            {props.shiftDuration === "" ? null : (
              <Text style={text.sub}>{fill(t.onlineFor, { time: shiftTime })}</Text>
            )}
          </View>
          <View style={{ rowGap: 6, alignItems: "flex-end" }}>
            <FxChip theme={theme} dense>
              {fill(selectFieldOpsPluralForm(t, "tripCount", locale, props.tripsCompleted), { count: num(props.tripsCompleted) })}
            </FxChip>
            {props.rating > 0 ? (
              <FxChip theme={theme} tone="info" dense icon="star">
                {num(Math.round(props.rating * 10) / 10)}
              </FxChip>
            ) : null}
          </View>
        </View>
      </HkCard>

      {active === null ? (
        <HkList theme={theme}>
          <HkRow theme={theme} lead={<HkTile theme={theme} icon="bike" />} title={t.noActive} sub={t.noActiveBody} />
        </HkList>
      ) : (
        <HkCard theme={theme} accent>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", columnGap: 10 }}>
            <Text style={{ ...text.label, color: theme.accent, flexShrink: 1 }}>{fill(t.activeTicket, { kind: kind(active) })}</Text>
            <FxLtrText style={{ ...text.value, fontSize: 18, lineHeight: 24, color: theme.success }}>
              {`+${num(active.payout)} ${symbol}`}
            </FxLtrText>
          </View>
          <View style={{ rowGap: 2, alignItems: "flex-start" }}>
            <Text style={{ ...text.heading, fontSize: 19, lineHeight: 26 }}>{active.vendor}</Text>
            <FxLtrText style={text.code}>{active.id}</FxLtrText>
          </View>
          <OrderPoint theme={theme} place={active.pickup} note={t.pickupEta} />
          <OrderPoint theme={theme} place={active.drop} note={fill(t.dropEta, { minutes: num(active.etaMin) })} drop />
          {active.cod > 0 ? (
            <FxChip theme={theme} tone="warning" icon="cash">
              {fill(t.collect, { amount: formatMobileV2CurrencyCompact(active.cod, currency, { locale }) })}
            </FxChip>
          ) : null}
          <FxButton theme={theme} variant="primary" size="lg" full icon="navigate" onPress={props.onNavigatePickup}>
            {t.navigatePickup}
          </FxButton>
        </HkCard>
      )}

      {upcoming.length === 0 ? null : (
        <>
          <HkLabel theme={theme}>{t.upNext}</HkLabel>
          <HkList theme={theme}>
            {upcoming.map((ticket) => (
              <HkRow
                key={ticket.id}
                theme={theme}
                lead={<HkTile theme={theme} icon={resolveKindIcon(ticket.kind)} tone="accent" />}
                title={ticket.vendor}
                sub={fill(t.route, { pickup: ticket.pickup, drop: ticket.drop })}
                right={(
                  <View style={{ alignItems: "flex-end", rowGap: 2 }}>
                    <FxLtrText style={{ ...text.value, color: theme.success }}>{`+${num(ticket.payout)}`}</FxLtrText>
                    <Text style={text.sub}>{fill(t.etaApprox, { minutes: num(ticket.etaMin) })}</Text>
                  </View>
                )}
              />
            ))}
          </HkList>
        </>
      )}
    </HkScreen>
  );
}
