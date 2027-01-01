// The confirmation after a delivery: who, when, what was handed over, whether the
// proof reached the server, and the next stop.

import * as React from "react";
import { ScrollView, Text as NativeText, View } from "react-native";
import { StatusText } from "./mobile-status-announcement";
import { createFieldOpsText } from "./mobile-v2-text";
import { isolateFieldOpsValue, type FieldOpsStrings } from "./i18n";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { FxIcon } from "./mobile-v2-icon";
import { FxButton, FxCard, FxChip, FxRow, FxSectionHead } from "./mobile-v2-primitives";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

export interface MobileV2DeliveredReceipt {
  readonly customer: string;
  /** Already in the display locale and time zone. */
  readonly time: string;
  readonly parcels: number;
  /** Set when only part of the stop's parcels were handed over. */
  readonly parcelsExpected: number | null;
  /** Cash kept, already formatted; null when the stop had none. */
  readonly cash: string | null;
  /** Both queued states are durable. A deferred closeout already reached the server for an attempt. */
  readonly proofStatus: "confirmed" | "queued" | "deferred";
}

export interface MobileV2DeliveredNextStop {
  readonly seq: number;
  readonly customer: string;
  readonly address: string;
}

export function MobileV2DeliveredScreen(props: {
  readonly theme: MobileV2Theme;
  readonly strings: FieldOpsStrings;
  readonly locale: string;
  readonly receipt: MobileV2DeliveredReceipt;
  readonly next: MobileV2DeliveredNextStop | null;
  readonly onGoToNext: () => void;
  readonly onBackToTasks: () => void;
}): React.ReactElement {
  const { theme: t, receipt, next } = props;
  const copy = props.strings.delivered;
  const number = (value: number): string => formatMobileV2Number(value, props.locale);
  const partial = receipt.parcelsExpected !== null;
  const deferred = receipt.proofStatus === "deferred";
  const tone = partial || deferred ? "warning" : "success";
  const titleText = deferred
    ? (partial ? copy.partialPendingTitle : copy.pendingTitle)
    : (partial ? copy.partialTitle : copy.title);
  const proof = {
    confirmed: { icon: "cloud-check", label: copy.proofSaved, tone: "success" },
    queued: { icon: "wifi-off", label: copy.waitingToSend, tone: "warning" },
    deferred: { icon: "cloud-up", label: props.strings.outbox.savedLocally, tone: "warning" },
  } as const;
  const chip = proof[receipt.proofStatus];
  return (
    <View style={{ flex: 1, backgroundColor: t.bg }}>
      <ScrollView contentContainerStyle={{ flexGrow: 1, padding: MOBILE_V2_SPACING["4xl"] }}>
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", rowGap: MOBILE_V2_SPACING["2xl"], paddingVertical: 40 }}>
          <View
            aria-hidden
            style={{
              width: 88,
              height: 88,
              borderRadius: 44,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: tone === "warning" ? t.warningSoft : t.successSoft,
            }}
          >
            <FxIcon name={deferred ? "clock" : "check"} size={44} color={t[tone]} />
          </View>
          <StatusText
            politeness="polite"
            style={{ color: t.ink, fontSize: 28, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold, textAlign: "center" }}
          >
            {titleText}
          </StatusText>
          <Text style={{ color: t.muted, fontSize: 15, fontFamily: MOBILE_V2_FONT_SANS, textAlign: "center" }}>
            {copy.whoAndWhen
              .replace("{customer}", () => isolateFieldOpsValue(receipt.customer))
              .replace("{time}", () => isolateFieldOpsValue(receipt.time))}
          </Text>
          <FxRow gap={MOBILE_V2_SPACING.md} wrap justify="center">
            {receipt.parcels > 0 ? (
              <FxChip theme={t} tone={partial ? "warning" : "neutral"} icon="package">
                {partial
                  ? copy.parcelsPart
                    .replace("{count}", () => number(receipt.parcels))
                    .replace("{total}", () => number(receipt.parcelsExpected ?? receipt.parcels))
                  : copy.parcels.replace("{count}", () => number(receipt.parcels))}
              </FxChip>
            ) : null}
            {receipt.cash !== null ? <FxChip theme={t} tone="accent" icon="cash">{receipt.cash}</FxChip> : null}
            <FxChip theme={t} tone={chip.tone} icon={chip.icon}>
              {chip.label}
            </FxChip>
          </FxRow>
        </View>
        {next !== null ? (
          <FxCard theme={t} style={{ borderColor: t.accent }}>
            <FxSectionHead theme={t} label={copy.nextStop.replace("{seq}", () => number(next.seq))} style={{ paddingTop: 0 }} />
            <Text style={{ color: t.ink, fontSize: 19, fontFamily: MOBILE_V2_FONT_SANS, fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold }}>
              {next.customer}
            </Text>
            <Text style={{ color: t.muted, fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong, fontFamily: MOBILE_V2_FONT_SANS, marginTop: 4 }}>
              {next.address}
            </Text>
          </FxCard>
        ) : null}
      </ScrollView>
      <View
        style={{
          paddingHorizontal: MOBILE_V2_SPACING["4xl"],
          paddingVertical: MOBILE_V2_SPACING["2xl"],
          rowGap: MOBILE_V2_SPACING.md,
          borderTopWidth: 1,
          borderTopColor: t.border,
          backgroundColor: t.surface,
        }}
      >
        {next !== null ? (
          <FxButton theme={t} variant="primary" full size="lg" icon="navigate" onPress={props.onGoToNext}>
            {copy.goToStop.replace("{seq}", () => number(next.seq))}
          </FxButton>
        ) : null}
        <FxButton theme={t} variant={next === null ? "primary" : "ghost"} full size={next === null ? "lg" : "md"} onPress={props.onBackToTasks}>
          {copy.backToTasks}
        </FxButton>
      </View>
    </View>
  );
}
