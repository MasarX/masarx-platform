// The in-page camera the start-of-day screens open to take one photo.

import * as React from "react";
import { ActivityIndicator, View } from "react-native";
import { CameraView } from "expo-camera";

import { AkGroup } from "./mobile-v2-account-kit";
import { FxButton, FxRow } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2CameraHandle {
  readonly takePictureAsync?: (options?: Record<string, unknown>) => Promise<unknown>;
}

export function MobileV2CameraCard(props: {
  readonly theme: MobileV2Theme;
  readonly cameraRef: React.RefObject<MobileV2CameraHandle | null>;
  readonly busy: boolean;
  readonly captureLabel: string;
  readonly cancelLabel: string;
  readonly onCapture: () => void;
  readonly onCancel: () => void;
}): React.ReactElement {
  const { theme, busy } = props;
  return (
    <AkGroup theme={theme}>
      <View style={{ height: 240, backgroundColor: theme.chrome }}>
        <CameraView ref={props.cameraRef as unknown as React.Ref<CameraView>} style={{ flex: 1 }} />
      </View>
      <FxRow gap={8} align="center" style={{ padding: 12 }}>
        <FxButton theme={theme} variant="primary" size="md" icon="camera" disabled={busy} onPress={props.onCapture} style={{ flex: 1 }}>
          {props.captureLabel}
        </FxButton>
        <FxButton theme={theme} variant="ghost" size="md" disabled={busy} onPress={props.onCancel}>
          {props.cancelLabel}
        </FxButton>
        {busy ? <ActivityIndicator color={theme.accent} /> : null}
      </FxRow>
    </AkGroup>
  );
}
