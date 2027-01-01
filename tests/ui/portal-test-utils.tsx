import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { loadMessages } from "../../apps/portal/i18n";
import { renderWithIntl } from "./test-utils";

/** Renders a Portal client screen with the Portal's own words and a signed-in person. */
export async function renderPortal(
  ui: React.ReactElement,
  {
    locale = "en",
    basePath = "/portal",
    capabilities = [],
    scopeType = null,
    scopeId = null,
  }: {
    locale?: "en" | "ar";
    basePath?: string;
    capabilities?: string[];
    scopeType?: string | null;
    scopeId?: string | null;
  } = {},
) {
  return renderWithIntl(
    <PortalContextProvider
      value={{
        basePath,
        userId: "user-1",
        timeZone: "Asia/Riyadh",
        organization: { id: "org-1", name: "Test organization" },
        scopeType,
        scopeId,
        capabilities,
      }}
    >
      {ui}
    </PortalContextProvider>,
    {
      locale,
      messages: (await loadMessages(locale)) as Record<string, unknown>,
    },
  );
}
