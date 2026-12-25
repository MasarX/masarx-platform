import { redirect } from "next/navigation";
import { createUiServerClient } from "@masarx/api/server";
import { resolveTrackingConfig, resolveTrackingOperatorHandoff } from "../../../../packages/ui/src/tracking-config";
import { portalPage } from "../_kit/portal-page";
import { TrackShipments } from "./_parts/track-shipments";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value.join("\n") : value)?.trim() ?? "";

export default portalPage<PageProps>(
  async ({ me, locale, safeBasePath }, { searchParams }) => {
    // Older links open one shipment through this page.
    if (first(searchParams.id)) redirect(`${safeBasePath ?? ""}/resources/shipments?id=${encodeURIComponent(first(searchParams.id))}`);

    const ui = createUiServerClient();
    const signedIn = Boolean(me?.user?.id);
    const [config, registry] = await Promise.all([
      ui.publicTrackingConfig().then((value) => resolveTrackingConfig(value, locale).config, () => null),
      signedIn ? ui.trackingRegistry().catch(() => null) : null,
    ]);
    // The lookup key takes our numbers and the sender's own references.
    const filterKey = config?.resourceKey === "shipments" ? "identifier" : config?.filterKey;
    const numbers =
      first(searchParams.tracking) || (config ? first(searchParams[config.paramKey]) || first(searchParams[config.filterKey]) : "") || first(searchParams.identifier);

    const handoff = registry?.resource_key === "shipments" ? resolveTrackingOperatorHandoff(registry.operator_handoff) : null;

    return (
      <TrackShipments
        lookup={config && filterKey ? { resource: config.resourceKey, filterKey } : null}
        initial={numbers}
        signedIn={signedIn}
        handoff={handoff}
        consoleUrl={!handoff ? undefined : process.env.CONSOLE_BASE_URL?.trim() || process.env.WORKSPACE_CONSOLE_BASE_URL?.trim() || process.env.VITE_CONSOLE_BASE_URL}
      />
    );
  },
  { authMode: "optional" }
);
