// What a scan step shows: a framed drawing of the thing to point at, and the live
// barcode camera that takes its place.

import * as React from "react";
import { Text as NativeText, View } from "react-native";
import { CameraView } from "expo-camera";
import { createFieldOpsText } from "./mobile-v2-text";
import { MOBILE_SCAN_CAMERA_BARCODE_TYPES } from "./mobile-shell-scan-input";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_RADII,
  MOBILE_V2_SPACING,
  MOBILE_V2_THEMES,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

/** Labels, ID cards and the signature pad are paper, whatever the theme. */
export const FX_PAPER = MOBILE_V2_THEMES.light;

// One label held in view scans once.
const REPEAT_MS = 1200;
const BARS = [3, 1, 2, 4, 1, 3, 1, 2, 1, 4, 2, 1, 3, 2, 1, 1, 4, 2, 3, 1, 2, 1, 3, 4, 1, 2, 3, 1];

export function FxViewfinder(props: {
  readonly theme: MobileV2Theme;
  readonly hint: string;
  readonly children: React.ReactNode;
}): React.ReactElement {
  const t = props.theme;
  return (
    <View
      style={{
        minHeight: 200,
        paddingVertical: MOBILE_V2_SPACING["5xl"],
        alignItems: "center",
        justifyContent: "center",
        rowGap: MOBILE_V2_SPACING["2xl"],
        borderRadius: MOBILE_V2_RADII.card,
        borderWidth: 1,
        borderColor: t.border,
        backgroundColor: t.surfaceAlt,
      }}
    >
      <View
        aria-hidden
        style={{
          paddingVertical: 18,
          paddingHorizontal: 22,
          borderRadius: MOBILE_V2_RADII.card,
          borderWidth: 2,
          borderColor: t.accent,
        }}
      >
        {props.children}
      </View>
      <Text
        style={{
          color: t.ink,
          fontSize: MOBILE_V2_TYPE_SIZES.bodyStrong,
          fontFamily: MOBILE_V2_FONT_SANS,
          fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
        }}
      >
        {props.hint}
      </Text>
    </View>
  );
}

export function FxBarcodeSketch(): React.ReactElement {
  return (
    <View style={{ flexDirection: "row", columnGap: 3, padding: 12, borderRadius: 6, backgroundColor: FX_PAPER.surface }}>
      {BARS.map((width, index) => (
        <View key={index} style={{ width, height: 46, backgroundColor: FX_PAPER.ink }} />
      ))}
    </View>
  );
}

export function FxBarcodeCamera(props: {
  readonly theme: MobileV2Theme;
  readonly onBarcode: (raw: string) => void;
}): React.ReactElement {
  const last = React.useRef<{ readonly data: string; readonly at: number } | null>(null);
  return (
    <View style={{ height: 240, borderRadius: MOBILE_V2_RADII.card, overflow: "hidden", backgroundColor: props.theme.chrome }}>
      <CameraView
        style={{ flex: 1 }}
        facing="back"
        onBarcodeScanned={(result) => {
          const data = String(result.data ?? "").trim();
          const now = Date.now();
          if (data === "" || (last.current?.data === data && now - last.current.at < REPEAT_MS)) return;
          last.current = { data, at: now };
          props.onBarcode(data);
        }}
        barcodeScannerSettings={{ barcodeTypes: MOBILE_SCAN_CAMERA_BARCODE_TYPES }}
      />
    </View>
  );
}
