// Mobile V2 single-select picker sheet — pixel-faithful port of design
// source flow-tasks.jsx SheetPickerLite / flow-route.jsx SheetPicker.
// One stacked row per option, a check on the active value.
//
// Audit F9: the Tasks / Route "Group" + "Sort" chips were toast-only
// stubs. They now open this sheet and the selection actually re-sorts /
// re-groups the list.

import * as React from "react";
import type { StyleProp, ViewStyle } from "react-native";

import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import { FxListCard, FxListRow } from "./mobile-v2-primitives";
import type { MobileV2Theme } from "./mobile-v2-themes";

export interface MobileV2PickerOption {
  readonly key: string;
  readonly label: string;
}

export interface MobileV2PickerSheetProps {
  readonly theme: MobileV2Theme;
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly options: ReadonlyArray<MobileV2PickerOption>;
  readonly value: string;
  readonly onPick: (key: string) => void;
  readonly style?: StyleProp<ViewStyle>;
}

export function MobileV2PickerSheet(
  props: MobileV2PickerSheetProps,
): React.ReactElement {
  const { theme } = props;
  return (
    <MobileV2BottomSheet
      theme={theme}
      visible={props.visible}
      onClose={props.onClose}
      title={props.title}
      style={props.style}
    >
      <FxListCard theme={theme}>
        {props.options.map((o) => (
          <FxListRow
            key={o.key}
            theme={theme}
            title={o.label}
            selected={o.key === props.value}
            onPress={() => props.onPick(o.key)}
            accessibilityLabel={o.label}
          />
        ))}
      </FxListCard>
    </MobileV2BottomSheet>
  );
}
