// #600: the stop and proof tabs read one stop. In live mode the tab
// shows that read's loading state, its error with a retry, or, when no
// stop is selected yet, a prompt to open the route. It never shows the
// demo stop in their place.

import * as React from "react";

import type { FieldOpsStrings } from "./i18n";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import { isMobileV2ListLoading } from "./mobile-v2-rpc-hooks";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2StopDetailStateViewProps {
  readonly theme: MobileV2Theme;
  /** Active V2 locale; selects the catalog for the default loading and error text. */
  readonly locale?: string;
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
  return (
    <MobileV2ListStateView
      theme={props.theme}
      locale={props.locale}
      isLoading={isMobileV2ListLoading(rpc)}
      isError={rpc.isError || noStop}
      errorTitle={noStop ? strings.stopNotSelected : undefined}
      errorMessage={noStop ? strings.stopNotSelectedHint : props.errorMessage}
      retryLabel={noStop ? strings.openRoute : strings.retry}
      onRetry={noStop ? props.onOpenRoute : () => { void rpc.refetch(); }}
    >
      {props.children}
    </MobileV2ListStateView>
  );
}
