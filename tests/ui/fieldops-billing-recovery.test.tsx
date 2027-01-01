import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FieldOpsRecovery } from "../../apps/fieldops/src/mobile-billing-recovery";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";
import type { EntitlementState } from "@masarx/api/mobile";

const mockChanges = new Set<(state: string) => void>();
const mockCanOpen = jest.fn();
const mockOpen = jest.fn();
jest.mock("react-native", () => ({
  ...jest.requireActual("react-native-web"),
  AppState: { currentState: "active", addEventListener: (_: string, cb: (state: string) => void) => {
    mockChanges.add(cb);
    return { remove: () => mockChanges.delete(cb) };
  } },
  Linking: { canOpenURL: (url: string) => mockCanOpen(url), openURL: (url: string) => mockOpen(url) },
}), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Path: Stub, Circle: Stub, Rect: Stub };
}, { virtual: true });

const organization_id = "00000000-0000-4000-8000-000000000011";
const destination = "https://portal.example.test/portal/billing";
const manager = ["saas_billing.read", "saas_billing.write"];
const read = jest.fn();
const start = jest.fn();
const signOut = jest.fn();
const summary = (state: EntitlementState) => ({ organization_id, state, recovery_href: "https://wrong.example.test/billing" });

function show(strings = EN_STRINGS as React.ComponentProps<typeof FieldOpsRecovery>["strings"], url = destination, capabilities = manager) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FieldOpsRecovery
        strings={strings}
        theme={MOBILE_V2_THEMES.dark}
        me={{ org: { id: organization_id }, user: { id: "driver" }, access_scope: { scope_type: "tenant", scope_id: null }, capabilities }}
        readSummary={read}
        onSignOut={signOut}
        configuredUrl={url}
      >
        <button onClick={start}>Start shift</button>
      </FieldOpsRecovery>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  read.mockResolvedValue(summary("past_due"));
  mockCanOpen.mockResolvedValue(true);
  mockOpen.mockResolvedValue(undefined);
});

test.each([EN_STRINGS, AR_STRINGS])("opens the configured Portal, then checks again before resuming work", async strings => {
  show(strings);
  const copy = strings.billing;
  const open = await screen.findByRole("button", { name: copy.open });
  expect(screen.getByText(copy.past_due)).toBeVisible();
  expect(screen.queryByText("Start shift")).toBeNull();
  expect(read).toHaveBeenCalledWith(organization_id);
  fireEvent.click(open);
  await waitFor(() => expect(mockOpen).toHaveBeenCalledWith(destination));
  expect(screen.queryByText("Start shift")).toBeNull();
  read.mockResolvedValue(summary("healthy"));
  fireEvent.click(screen.getByRole("button", { name: copy.retry }));
  expect(await screen.findByText("Start shift")).toBeVisible();
  expect(screen.queryByText(copy.open)).toBeNull();
});

test.each(["/portal/billing", "https:example.test/billing", "http://portal.example.test/billing", "https://x@y.test/billing", "https://portal.example.test/billing?redirect=bad", ""])("refuses %s", async url => {
  show(EN_STRINGS, url);
  expect(await screen.findByText(EN_STRINGS.billing.openFailed)).toBeVisible();
  expect(screen.queryByText(EN_STRINGS.billing.open)).toBeNull();
  expect(mockOpen).not.toHaveBeenCalled();
});

test.each([false, true])("announces an unavailable handler or failed launch in Arabic", async supported => {
  mockCanOpen.mockResolvedValue(supported);
  mockOpen.mockRejectedValue(new Error("private failure"));
  show(AR_STRINGS);
  fireEvent.click(await screen.findByRole("button", { name: AR_STRINGS.billing.open }));
  expect(await screen.findByRole("alert")).toHaveTextContent(AR_STRINGS.billing.openFailed);
  expect(mockOpen).toHaveBeenCalledTimes(supported ? 1 : 0);
  expect(screen.queryByText(/private failure|Start shift/)).toBeNull();
});

test.each([[], ["saas_billing.read"]].map(capabilities => ({ capabilities })))("directs $capabilities to an administrator", async ({ capabilities }) => {
  show(EN_STRINGS, destination, capabilities);
  expect(await screen.findByText(EN_STRINGS.billing.contact)).toBeVisible();
  expect(screen.queryByText(EN_STRINGS.billing.open)).toBeNull();
  expect(screen.queryByText("Start shift")).toBeNull();
});

test("rejects a healthy response for another organization, then retries the authorized read", async () => {
  read.mockResolvedValueOnce({ ...summary("healthy"), organization_id: "other" });
  show();
  expect(await screen.findByRole("alert")).toHaveTextContent(EN_STRINGS.billing.failed);
  expect(screen.queryByText("Start shift")).toBeNull();
  read.mockResolvedValue(summary("soft_limit"));
  fireEvent.click(screen.getByText(EN_STRINGS.billing.retry));
  expect(await screen.findByText("Start shift")).toBeVisible();
  expect(screen.getByText(EN_STRINGS.billing.soft_limit)).toBeVisible();
});

test("sign-out remains reachable while blocked and reports a failed local sign-out", async () => {
  signOut.mockRejectedValue(new Error("private failure"));
  show(AR_STRINGS);
  fireEvent.click(await screen.findByRole("button", { name: AR_STRINGS.more.signOut }));
  expect(await screen.findByText(AR_STRINGS.confirm.signOutFailedMessage)).toBeVisible();
  expect(signOut).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Start shift")).toBeNull();
});

test("foreground requires a fresh decision before starting a shift", async () => {
  read.mockResolvedValueOnce(summary("healthy"));
  show();
  fireEvent.click(await screen.findByText("Start shift"));
  expect(start).toHaveBeenCalledTimes(1);
  let resolve!: (value: ReturnType<typeof summary>) => void;
  read.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  act(() => mockChanges.forEach(change => { change("background"); change("active"); }));
  expect(screen.queryByText("Start shift")).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText(EN_STRINGS.more.signOut)).toBeVisible();
  resolve(summary("suspended"));
  expect(await screen.findByText(EN_STRINGS.billing.suspended)).toBeVisible();
  expect(screen.queryByText("Start shift")).toBeNull();
  expect(start).toHaveBeenCalledTimes(1);
  read.mockResolvedValueOnce(summary("healthy"));
  fireEvent.click(screen.getByText(EN_STRINGS.billing.retry));
  fireEvent.click(await screen.findByText("Start shift"));
  expect(start).toHaveBeenCalledTimes(2);
});

test("web focus hides the healthy shell until the scoped read succeeds", async () => {
  read.mockResolvedValueOnce(summary("healthy")).mockRejectedValueOnce(new Error());
  show();
  expect(await screen.findByText("Start shift")).toBeVisible();
  fireEvent.focus(window);
  expect(screen.queryByText("Start shift")).toBeNull();
  expect(await screen.findByRole("alert")).toHaveTextContent(EN_STRINGS.billing.failed);
  expect(start).not.toHaveBeenCalled();
});
