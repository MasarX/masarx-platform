// One pickup: how many parcels are scanned, where to go, and the scan, hand
// over and failure actions.

import * as React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

import { selectFieldOpsPluralForm } from "./i18n";
import { StatusText } from "./mobile-status-announcement";
import {
  HkCard,
  HkFacts,
  HkFigure,
  HkNote,
  HkPair,
  HkRing,
  HkScreen,
  HkTile,
  HkText as Text,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import {
  MOBILE_V2_PICKUP_DEFAULT_FAILURE_REASONS,
  getMobileV2PickupFailureReasonLabel,
} from "./mobile-v2-pickup-policy";
import type { MobileV2Pickup } from "./mobile-v2-pickups-screen";
import { FxButton } from "./mobile-v2-primitives";
import { MobileV2ScanPolicyFeedback, type MobileV2ScanPolicyNotice } from "./mobile-v2-scan-policy-feedback";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2PickupDetailScreenProps {
  readonly theme: MobileV2Theme;
  readonly pickup: MobileV2Pickup;
  readonly onGo?: () => void;
  readonly onBack?: () => void;
  readonly onNote?: () => void;
  readonly onScanParcel?: () => void;
  readonly scanPolicyNotice?: MobileV2ScanPolicyNotice;
  readonly onAddManually?: () => void;
  readonly onConfirm?: () => void;
  readonly onFail?: () => void;
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2PickupDetailScreen(
  props: MobileV2PickupDetailScreenProps,
): React.ReactElement {
  const { theme, pickup } = props;
  const { locale, strings, num, fill, pair } = useHkLocale(props.locale);
  const copy = strings.pickupDetail;
  const text = hkText(theme);
  const pct = pickup.expectedQty > 0 ? Math.round((pickup.picked / pickup.expectedQty) * 100) : 0;
  const remaining = Math.max(0, pickup.expectedQty - pickup.picked);
  const isPending = pickup.status === "pending";
  const canScan = isPending && props.onScanParcel !== undefined;
  const reasons: Readonly<Record<string, unknown>> = copy.failureReasons;
  const catalogReason = pickup.failureReason ? reasons[pickup.failureReason] : undefined;
  const failureReason = typeof catalogReason === "string"
    ? catalogReason
    : pickup.failureReason
      ? getMobileV2PickupFailureReasonLabel(pickup.failureReason, MOBILE_V2_PICKUP_DEFAULT_FAILURE_REASONS)
      : copy.failureRecorded;
  // Handing over is the main action once there is nothing left to scan.
  const handOverFirst = remaining === 0 || !canScan;
  const handOver = (
    <FxButton
      theme={theme}
      variant={handOverFirst ? "success" : "soft"}
      full
      size="lg"
      icon="check"
      onPress={props.onConfirm}
      testID="mobile-action-tasks.complete"
    >
      {pickup.picked === 0 ? copy.pickupHandoffPlain : fill(copy.pickupHandoff, { count: num(pickup.picked) })}
    </FxButton>
  );
  const fail = (
    <FxButton
      theme={theme}
      variant="outline-danger"
      full
      size="lg"
      onPress={props.onFail}
      testID="mobile-action-tasks.exception"
    >
      {copy.pickupFailure}
    </FxButton>
  );

  return (
    <HkScreen
      theme={theme}
      locale={props.locale}
      style={props.style}
      footer={!isPending ? (
        <FxButton theme={theme} variant="soft" size="lg" full icon="check" onPress={props.onBack}>
          {copy.doneBackToPickups}
        </FxButton>
      ) : (
        <>
          {remaining > 0 ? (
            <FxButton theme={theme} variant="primary" full size="lg" icon="scan" disabled={!canScan} onPress={props.onScanParcel}>
              {fill(selectFieldOpsPluralForm(copy, "continueScanning", locale, remaining), { n: num(remaining) })}
            </FxButton>
          ) : null}
          <HkPair even side={fail} main={handOver} />
        </>
      )}
    >
      <HkFigure
        theme={theme}
        label={copy.scanned}
        value={num(pickup.picked)}
        total={num(pickup.expectedQty)}
        sub={fill(selectFieldOpsPluralForm(strings.loaderToday, "parcelsLeft", locale, remaining), { count: num(remaining) })}
        right={<HkRing theme={theme} pct={pct} label={`${num(pct)}%`} />}
      >
        <HkFacts
          theme={theme}
          items={[
            { label: copy.waybill, value: pickup.wb },
            ...(pickup.sealRequired
              ? [{ label: copy.seal, value: copy.sealRequired, prose: true, tone: "warning" as const }]
              : []),
          ]}
        />
      </HkFigure>

      <HkCard theme={theme}>
        <View style={{ flexDirection: "row", alignItems: "center", columnGap: 12 }}>
          <HkTile theme={theme} icon="pin" />
          <View style={{ flex: 1, minWidth: 0, rowGap: 3, alignItems: "flex-start" }}>
            <Text style={text.title}>{pair(pickup.address, pickup.area)}</Text>
            {pickup.instructions === undefined ? null : <Text style={text.sub}>{pickup.instructions}</Text>}
          </View>
          <FxButton theme={theme} variant="soft" icon="navigate" onPress={props.onGo}>
            {copy.go}
          </FxButton>
        </View>
        <FxButton theme={theme} variant="soft" full icon="message" onPress={props.onNote}>
          {copy.note}
        </FxButton>
      </HkCard>

      {pickup.status === "failed" ? (
        <HkNote theme={theme} tone="danger">
          {pickup.failureNote ? pair(failureReason, pickup.failureNote) : failureReason}
        </HkNote>
      ) : null}
      {pickup.picked > pickup.expectedQty ? (
        <HkNote theme={theme} tone="warning">
          {fill(copy.mismatch, { picked: num(pickup.picked), expected: num(pickup.expectedQty) })}
        </HkNote>
      ) : null}
      {isPending && !canScan ? (
        props.scanPolicyNotice === undefined ? (
          <StatusText politeness="polite" style={text.sub}>{copy.scanNotAllowed}</StatusText>
        ) : (
          <MobileV2ScanPolicyFeedback theme={theme} locale={props.locale} notice={props.scanPolicyNotice} />
        )
      ) : null}
      {/* #678: shown only when the scan policy allows manual entry. */}
      {isPending && props.onAddManually !== undefined ? (
        <FxButton theme={theme} variant="soft" full icon="plus" onPress={props.onAddManually}>
          {copy.addManually}
        </FxButton>
      ) : null}
    </HkScreen>
  );
}
