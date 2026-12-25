// First sign-in role question. The server keeps the chosen role, so a person with
// several roles is asked only while the server holds none they still have.

import * as React from "react";
import { View } from "react-native";

import { getStrings, resolveFieldOpsWorkRoleLabel, resolveLocaleCode } from "./i18n";
import type { MobileV2IconName } from "./mobile-v2-icon-specs";
import { MobileV2RoleSelectScreen } from "./mobile-v2-role-select-screen";
import type { MobileV2ActiveRoleEnvelope, MobileV2Role } from "./mobile-v2-rpc-hooks";
import type { MobileV2Theme } from "./mobile-v2-themes";

const ROLE_ICONS: Readonly<Record<MobileV2Role, MobileV2IconName>> = {
  driver: "truck",
  loader: "package",
  rider: "bike",
  supervisor: "shield",
};

export function mobileV2NeedsRoleChoice(envelope: MobileV2ActiveRoleEnvelope | undefined): boolean {
  if (envelope === undefined || envelope.assignedRoles.length < 2) return false;
  return (envelope.switchedAt ?? null) === null || !envelope.assignedRoles.includes(envelope.activeRole);
}

export interface MobileV2RoleGateProps {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly roles: ReadonlyArray<MobileV2Role>;
  readonly name: string;
  readonly badge: string;
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly onChoose: (role: MobileV2Role) => void;
  readonly onSignOut: () => void;
}

export function MobileV2RoleGate(props: MobileV2RoleGateProps): React.ReactElement {
  const [selected, setSelected] = React.useState<string | null>(null);
  const localeCode = resolveLocaleCode(props.locale);
  const subs = getStrings(localeCode).roleSelectScreen.roleSubs;
  const role = props.roles.find((candidate) => candidate === selected);
  return (
    <View style={{ flex: 1 }} testID="mobile-v2-role-gate">
      <MobileV2RoleSelectScreen
        theme={props.theme}
        locale={props.locale}
        availableRoles={props.roles.map((id) => ({
          id,
          icon: ROLE_ICONS[id],
          title: resolveFieldOpsWorkRoleLabel(id, localeCode),
          sub: subs[id],
        }))}
        selectedRoleId={selected}
        employeeId={props.badge}
        displayName={props.name}
        busy={props.busy}
        errorMessage={props.errorMessage}
        onSelect={setSelected}
        onStart={() => {
          if (role !== undefined) props.onChoose(role);
        }}
        onSignOut={props.onSignOut}
      />
    </View>
  );
}
