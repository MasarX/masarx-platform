import { formatReferenceValue } from "../../../../packages/ui/src/resource-utils";
import { portalPage } from "../_kit/portal-page";
import { AccessUnavailable } from "./_parts/access-unavailable";
import { MyAccess } from "./_parts/my-access";

const reference = (value: string | null | undefined) =>
  value?.trim() ? formatReferenceValue(value.trim()) : null;

export default portalPage(({ me }) =>
  me ? (
    <MyAccess
      person={{
        name: me.user?.name ?? null,
        email: me.user?.email ?? null,
        role: me.user?.user_type ?? null,
        locale: me.locale ?? null,
        scopeLabel: me.access_scope?.scope_label ?? null,
        references: {
          user: reference(me.user?.id),
          organization: reference(me.org?.id),
          scope: reference(me.access_scope?.scope_id),
          settings: reference(me.settings_resolution_id),
        },
      }}
    />
  ) : (
    <AccessUnavailable current="mine" testId="portal-access-error" />
  ),
);
