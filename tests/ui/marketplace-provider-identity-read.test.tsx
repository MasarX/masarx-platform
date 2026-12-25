import { createUiServerClient } from "@masarx/api/server";
import { getUiDefaults } from "@masarx/config";
import { fireEvent, screen } from "@testing-library/react";
import { RouteErrorPage as ProviderRouteError } from "../../packages/ui/src/route-error-page";
import { MarketplaceProviderWorkboardPage } from "../../packages/ui/src/marketplace-provider-workboard-page";
import { formatDateTimeRange } from "../../packages/ui/src/pickup-operations-utils";
import { renderWithIntl } from "./test-utils";

const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("../../packages/ui/src/marketplace-action-form", () => ({ MarketplaceActionForm: () => null }));
jest.mock(
  "@masarx/ui/client",
  () => ({ RouteErrorPage: jest.requireActual("../../packages/ui/src/route-error-page").RouteErrorPage }),
  { virtual: true },
);

const starts_at = "2026-12-01T22:00:00Z";
const ends_at = "2026-12-01T23:30:00Z";
const timezone = "Asia/Riyadh";
const me = jest.fn();
const load = () => MarketplaceProviderWorkboardPage({
  appBasePath: "/portal", baseHref: "/portal/marketplace/provider", testIdPrefix: "provider",
});

beforeEach(() => {
  me.mockReset().mockResolvedValue({ timezone, capabilities: [] });
  mockRefresh.mockReset();
  jest.mocked(createUiServerClient).mockReturnValue({
    me,
    marketplaceProviderWorkboard: async () => ({
      availability_windows: [{ id: "window", starts_at, ends_at }],
    }),
  } as unknown as ReturnType<typeof createUiServerClient>);
});

function expectWindow(zone: string) {
  const expected = formatDateTimeRange(starts_at, ends_at, getUiDefaults().locale, zone);
  expect(screen.getByText((_, node) => node?.textContent === expected, { selector: "bdi" })).toBeVisible();
}

it("shows availability in the organization time zone", async () => {
  renderWithIntl(await load());
  expectWindow(timezone);
});

it("offers retry instead of UTC on timeout and reads the time zone again on refresh", async () => {
  const timeout = { code: "57014", message: "canceling statement due to statement timeout", details: null, hint: null };
  me.mockRejectedValueOnce(timeout);
  const failure = await load().then(() => null, (error: unknown) => error);
  expect(failure).toBe(timeout);

  const reset = jest.fn();
  mockRefresh.mockImplementationOnce(load);
  const view = renderWithIntl(<ProviderRouteError error={failure as Error} reset={reset} />);
  expect(screen.getByTestId("route-error-page")).toBeVisible();
  expect(screen.queryByTestId("provider-ready")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /try again/i }));
  expect(reset).toHaveBeenCalledTimes(1);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  view.rerender(await mockRefresh.mock.results[0].value);
  expect(me).toHaveBeenCalledTimes(2);
  expect(screen.queryByTestId("route-error-page")).toBeNull();
  expectWindow(timezone);
});

it("keeps the existing UTC display when the server refuses the identity read", async () => {
  me.mockRejectedValueOnce({
    code: "42501", message: "permission denied for function ui_me_v1", details: null, hint: null,
  });
  renderWithIntl(await load());
  expect(me).toHaveBeenCalledTimes(1);
  expectWindow("UTC");
});
