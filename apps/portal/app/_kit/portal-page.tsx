import type { ReactNode } from "react";
import { resolveCapabilitySet } from "@masarx/ui";
import { normalizeUiScope } from "@masarx/api";
import { resolveUiDisplayTimeZone, resolveUiTimeZone } from "../../../../packages/ui/src/i18n";
import type { AppViewContextWithConfig, DefaultPageProps } from "../../../shared/app-layout";
import { withPortalConfig } from "../app-context";
import { PortalContextProvider } from "./portal-context";
import { DisplayTimeZoneProvider, TimeZoneProvider } from "./format";

/** A signed-in Portal page. Client parts read the person, scope, time zone and base path with `usePortal`. */
export function portalPage<P = DefaultPageProps>(
  render: (context: AppViewContextWithConfig, props: P) => ReactNode | Promise<ReactNode>,
  /** `authMode: "optional"` for the few pages people may open signed out. */
  options?: Parameters<typeof withPortalConfig>[1]
) {
  return withPortalConfig<P>(async (base, props) => {
    const context = base as AppViewContextWithConfig;
    const { me } = context;
    const scope = normalizeUiScope({
      scopeType: me?.access_scope?.scope_type ?? null,
      scopeId: me?.access_scope?.scope_id ?? null,
    });
    const timeZone = resolveUiTimeZone(me);
    const displayTimeZone = resolveUiDisplayTimeZone(me);
    return (
      <PortalContextProvider
        value={{
          basePath: context.safeBasePath ?? "",
          timeZone,
          displayTimeZone,
          userId: me?.user?.id ?? context.sessionUserId,
          organization: me?.org ? { id: me.org.id, name: me.org.name ?? null } : null,
          scopeType: scope.scopeType ?? null,
          scopeId: scope.scopeId ?? null,
          capabilities: [...resolveCapabilitySet(me?.capabilities ?? [])],
        }}
      >
        <TimeZoneProvider value={timeZone}>
          <DisplayTimeZoneProvider value={displayTimeZone}>{await render(context, props)}</DisplayTimeZoneProvider>
        </TimeZoneProvider>
      </PortalContextProvider>
    );
  }, options);
}
