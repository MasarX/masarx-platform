import * as React from "react";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../apps/portal/messages/areas/en/frame.json";
import { PortalGate } from "../../apps/portal/app/_frame/gate";

jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock("@masarx/ui", () => ({ AuthGate: () => <div data-testid="shared-gate" /> }));

const show = (props: Partial<React.ComponentProps<typeof PortalGate>>) =>
  render(
    <NextIntlClientProvider locale="en" messages={{ portal: { frame: en } }}>
      <PortalGate appLabel="Portal" testIdPrefix="portal" appBasePath="/portal" {...props}>
        <p>Page</p>
      </PortalGate>
    </NextIntlClientProvider>
  );

test("a person with a working account sees the page", () => {
  show({});
  expect(screen.getByText("Page")).toBeInTheDocument();
});

test.each([
  ["no session", { forceAuth: true }],
  ["an authenticator step", { contextError: { code: "PT403", message: "mfa_required" } }],
  ["an expired session", { contextError: { code: "PGRST301", message: "JWT expired" } }],
])("%s leads to the shared sign-in", (_case, props) => {
  show(props);
  expect(screen.getByTestId("shared-gate")).toBeInTheDocument();
  expect(screen.queryByText("Page")).toBeNull();
});

test("an account that could not load is not a sign-in problem: try again or sign out", () => {
  show({ contextError: new TypeError("fetch failed") });
  expect(screen.queryByTestId("shared-gate")).toBeNull();
  expect(screen.getByTestId("portal-context-unavailable")).toHaveTextContent(en.states.account.title);
  expect(screen.getByRole("link", { name: en.states.signOut })).toHaveAttribute("href", "/portal/auth/sign-out");
});
