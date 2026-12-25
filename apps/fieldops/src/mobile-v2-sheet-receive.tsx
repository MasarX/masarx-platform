// Receive a truck: check its seal first, then scan and count the parcels.

import * as React from "react";
import { TextInput, type StyleProp, type ViewStyle } from "react-native";

import { StatusText } from "./mobile-status-announcement";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import {
  HkBar,
  HkBody,
  HkCard,
  HkFacts,
  HkFigure,
  HkLabel,
  HkNote,
  HkText as Text,
  hkInput,
  hkText,
  useHkLocale,
} from "./mobile-v2-hub-kit";
import { FxButton } from "./mobile-v2-primitives";
import { resolveMobileV2ReceiveSubtitle } from "./mobile-v2-sheet-readiness";
import { resolveFieldOpsInputStyle } from "./mobile-v2-text";
import { MOBILE_V2_FONT_MONO, type MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2ReceiveSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  /** `seal` asks for the seal number before unloading; `count` shows the counts. */
  readonly step?: "seal" | "count";
  /** Supplier / line-haul identifier shown in the editable field. */
  readonly supplier: string;
  /** Left out when the supplier is fixed: the field is not shown. */
  readonly onSupplierChange?: (next: string) => void;
  readonly sealNo?: string;
  readonly onSealNoChange?: (next: string) => void;
  /** Replaces the counts when the trip has no parcel list to count against. */
  readonly countNote?: string;
  readonly errorMessage?: string;
  readonly isBusy?: boolean;
  /** Total parcels expected on the inbound manifest. */
  readonly expectedCount: number;
  /** Parcels scanned so far. */
  readonly scannedCount: number;
  /** Records the next scanned parcel (the in-card "Scan next parcel" CTA). */
  readonly onScanParcel: () => void;
  /** Closes the manifest + seals the pallets (primary footer CTA). */
  readonly onConfirm: () => void;
  /** Parcels expected but not yet scanned — drives the "N missing" chip. */
  readonly missingCount: number;
  /** Parcels scanned beyond the manifest — drives the "N surplus" chip. */
  readonly surplusCount?: number;
  /** Parcels reconciled clean — drives the "N verified" chip. */
  readonly verifiedCount: number;
  /**
   * Optional subtitle override. Caller composes the subtitle string based
   * on its own state context. If omitted, falls back to a manifest-style
   * label derived from the supplier id.
   */
  readonly subtitle?: string;
  /** Optional display locale (defaults to theme context locale or "en"). */
  readonly locale?: string;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2ReceiveSheet(
  props: MobileV2ReceiveSheetProps,
): React.ReactElement {
  const { theme } = props;
  const { locale, strings, num, direction } = useHkLocale(props.locale);
  const copy = strings.receiveSheet;
  const text = hkText(theme);
  const sealStep = props.step === "seal";
  const fieldValue = sealStep ? props.sealNo ?? "" : props.supplier;
  const onFieldChange = sealStep ? props.onSealNoChange : props.onSupplierChange;

  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={copy.title}
      subtitle={resolveMobileV2ReceiveSubtitle({
        subtitle: props.subtitle,
        manifestId: props.supplier,
        locale,
      })}
      style={props.style}
      primary={
        <FxButton
          theme={theme}
          variant={sealStep ? "primary" : "success"}
          full
          size="lg"
          icon="check"
          onPress={props.onConfirm}
          disabled={props.isBusy === true || (sealStep && fieldValue.trim() === "")}
          accessibilityLabel={sealStep ? copy.checkSealCta : copy.closeManifestA11y}
        >
          {sealStep ? copy.checkSealCta : copy.closeManifestCta}
        </FxButton>
      }
    >
      <HkBody locale={props.locale}>
        {onFieldChange === undefined ? null : (
          <>
            <HkLabel theme={theme}>{sealStep ? copy.sealLabel : copy.supplierLabel}</HkLabel>
            <TextInput
              value={fieldValue}
              onChangeText={onFieldChange}
              accessibilityLabel={sealStep ? copy.sealLabel : copy.supplierA11y}
              autoCapitalize={sealStep ? "characters" : undefined}
              autoCorrect={sealStep ? false : undefined}
              placeholderTextColor={theme.muted}
              style={resolveFieldOpsInputStyle({ ...hkInput(theme, direction), fontFamily: MOBILE_V2_FONT_MONO }, fieldValue)}
            />
            {sealStep ? <Text style={text.sub}>{copy.sealHint}</Text> : null}
          </>
        )}
        {props.errorMessage !== undefined ? (
          <StatusText politeness="assertive" style={{ ...text.sub, color: theme.danger, writingDirection: direction }}>
            {props.errorMessage}
          </StatusText>
        ) : null}
        {sealStep ? null : (
          <>
            {props.countNote !== undefined ? (
              <HkNote theme={theme} tone="neutral" icon="info">{props.countNote}</HkNote>
            ) : (
              <HkCard theme={theme}>
                <HkFigure theme={theme} label={copy.scannedLabel} value={num(props.scannedCount)} total={num(props.expectedCount)} />
                <HkBar theme={theme} pct={props.expectedCount > 0 ? (props.scannedCount / props.expectedCount) * 100 : 0} />
                <HkFacts
                  theme={theme}
                  items={[
                    { label: copy.missingLabel, value: num(props.missingCount), tone: props.missingCount > 0 ? "warning" : undefined },
                    { label: copy.verifiedLabel, value: num(props.verifiedCount) },
                    ...(props.surplusCount === undefined
                      ? []
                      : [{ label: copy.surplusLabel, value: num(props.surplusCount), tone: props.surplusCount > 0 ? "danger" as const : undefined }]),
                  ]}
                />
              </HkCard>
            )}
            <FxButton theme={theme} variant="primary" size="lg" full icon="scan" onPress={props.onScanParcel}>
              {copy.scanNextParcelCta}
            </FxButton>
          </>
        )}
      </HkBody>
    </MobileV2BottomSheet>
  );
}
