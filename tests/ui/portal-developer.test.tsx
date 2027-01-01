import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DeveloperHub } from "../../apps/portal/app/developer/_parts/developer-hub";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { loadMessages } from "../../apps/portal/i18n";
import { renderWithIntl } from "./test-utils";

async function show(capabilities: string[], locale: "en" | "ar" = "en") {
  return renderWithIntl(
    <PortalContextProvider
      value={{
        basePath: "/portal",
        timeZone: "UTC",
        userId: null,
        organization: null,
        scopeType: "client",
        scopeId: null,
        capabilities,
      }}
    >
      <DeveloperHub />
    </PortalContextProvider>,
    {
      locale,
      messages: (await loadMessages(locale)) as Record<string, unknown>,
    },
  );
}

it("denies users without a developer capability", async () => {
  await show([]);
  expect(screen.getByTestId("portal-developer-denied")).toBeInTheDocument();
  expect(screen.queryByRole("link")).toBeNull();
});

it("separates outbound updates from keys, request logs and onboarding", async () => {
  await show(["client_updates.manage"], "ar");
  expect(screen.getByRole("link", { name: "فاحص التسليم" })).toHaveAttribute(
    "href",
    "/portal/account/updates#updates-deliveries",
  );
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("link", { name: "إعداد التكامل" })).toBeNull();
});

it("never offers the live host as a sandbox example", async () => {
  const user = userEvent.setup();
  const old = process.env.NEXT_PUBLIC_API_GATEWAY_URL;
  const oldSandbox = process.env.NEXT_PUBLIC_API_GATEWAY_SANDBOX_URL;
  try {
    process.env.NEXT_PUBLIC_API_GATEWAY_URL = "https://live.example.test";
    process.env.NEXT_PUBLIC_API_GATEWAY_SANDBOX_URL =
      "https://live.example.test/";
    await show(["client_api_keys.manage", "integrations.read"]);
    expect(
      screen.getByRole("link", { name: "Integration setup" }),
    ).toHaveAttribute("href", "/portal/developer/onboarding");
    await user.click(screen.getByRole("button", { name: "API reference" }));
    expect(
      screen.getByTestId("portal-developer-reference"),
    ).not.toHaveTextContent("live.example.test");
    await user.selectOptions(
      screen.getByTestId("developer-sandbox-toggle"),
      "live",
    );
    expect(screen.getByLabelText("Generated cURL request")).toHaveTextContent(
      "https://live.example.test/api/v1/shipments",
    );
  } finally {
    if (old === undefined) delete process.env.NEXT_PUBLIC_API_GATEWAY_URL;
    else process.env.NEXT_PUBLIC_API_GATEWAY_URL = old;
    if (oldSandbox === undefined)
      delete process.env.NEXT_PUBLIC_API_GATEWAY_SANDBOX_URL;
    else process.env.NEXT_PUBLIC_API_GATEWAY_SANDBOX_URL = oldSandbox;
  }
});
