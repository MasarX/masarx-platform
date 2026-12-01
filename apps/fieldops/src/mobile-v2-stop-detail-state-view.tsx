// #600: the stop and proof tabs read one stop. In live mode the tab
// shows that read's loading state, its error with a retry, or, when no
// stop is selected yet, a prompt to open the route. It never shows the
// demo stop in their place. When a refresh fails after the stop has
// loaded (for example after a proof-of-delivery save), the loaded stop
// stays on screen with the error and a retry above it.

import * as React from "react";
import { Text, View } from "react-native";

import { StatusAnnouncer, statusAnnouncementProps } from "./mobile-status-announcement";
import type { FieldOpsStrings } from "./i18n";
import { FxIcon } from "./mobile-v2-icon";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import { FxButton } from "./mobile-v2-primitives";
import { isMobileV2ListLoading } from "./mobile-v2-rpc-hooks";
import {
  MOBILE_V2_FONT_SANS,
  MOBILE_V2_SPACING,
  MOBILE_V2_TYPE_SIZES,
  MOBILE_V2_TYPE_WEIGHTS,
  type MobileV2Theme,
} from "./mobile-v2-themes";

export interface MobileV2StopDetailStateViewProps {
  readonly theme: MobileV2Theme;
  /** Active V2 locale; selects the catalog for the default loading and error text. */
  readonly locale: string;
  readonly rpc: {
    readonly isLoading: boolean;
    readonly isError: boolean;
    readonly data: unknown;
    readonly refetch: () => Promise<unknown>;
  };
  readonly strings: FieldOpsStrings["liveReads"];
  /** The read's safe error text, already formatted for the user. */
  readonly errorMessage: string;
  readonly onOpenRoute: () => void;
  readonly children: React.ReactNode;
}

export function MobileV2StopDetailStateView(props: MobileV2StopDetailStateViewProps): React.ReactElement {
  const { rpc, strings } = props;
  // A disabled read (no persisted stop selected) is neither loading nor failed.
  const noStop = rpc.data === undefined && !rpc.isLoading && !rpc.isError;
  // A failed refresh keeps the loaded stop: the error and retry sit above it.
  const staleError = rpc.isError && rpc.data !== undefined;
  const retry = () => {
    void rpc.refetch();
  };
  const { theme } = props;
  return (
    <MobileV2ListStateView
      theme={theme}
      locale={props.locale}
      isLoading={isMobileV2ListLoading(rpc)}
      isError={(rpc.isError && !staleError) || noStop}
      errorTitle={noStop ? strings.stopNotSelected : undefined}
      errorMessage={noStop ? strings.stopNotSelectedHint : props.errorMessage}
      retryLabel={noStop ? strings.openRoute : strings.retry}
      onRetry={noStop ? props.onOpenRoute : retry}
    >
      {/* Same two slots in every state, so the wizard below keeps its state. */}
      {staleError ? (
        <View
          {...statusAnnouncementProps("assertive")}
          style={{
            flexDirection: "row",
            alignItems: "center",
            columnGap: MOBILE_V2_SPACING.lg,
            padding: MOBILE_V2_SPACING.lg,
            backgroundColor: theme.dangerSoft,
          }}
        >
          <FxIcon name="alert" size={18} color={theme.danger} />
          <View style={{ flex: 1 }}>
            <Text
              style={{
                color: theme.ink,
                fontFamily: MOBILE_V2_FONT_SANS,
                fontSize: MOBILE_V2_TYPE_SIZES.body,
                fontWeight: MOBILE_V2_TYPE_WEIGHTS.semibold,
              }}
            >
              {strings.stopRefreshFailed}
            </Text>
            {/* danger on dangerSoft is the themes' error-text pair: at least 4.5:1 in every theme (WCAG 1.4.3). */}
            <Text style={{ color: theme.danger, fontFamily: MOBILE_V2_FONT_SANS, fontSize: MOBILE_V2_TYPE_SIZES.body }}>
              {props.errorMessage}
            </Text>
            <StatusAnnouncer message={`${strings.stopRefreshFailed} ${props.errorMessage}`} />
          </View>
          <FxButton theme={theme} variant="soft" size="sm" onPress={retry} accessibilityLabel={strings.retry}>
            {strings.retry}
          </FxButton>
        </View>
      ) : null}
      {props.children}
    </MobileV2ListStateView>
  );
}
