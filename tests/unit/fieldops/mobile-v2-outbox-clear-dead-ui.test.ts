/** @jest-environment jsdom */
// #2200: the V2 More card and Sync queue show "Clear dead" (catalog copy in
// English and Arabic, a 46 px button) only while dead entries are held. A tap
// opens the shared confirm step; accepting it clears the dead departure through
// the app's outbox store, and departure can be requested again.
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createOutbox } from "@masarx/mobile-core";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import { enqueueRouteDeparture, routeDepartureQueueId, routeDepartureRequestState } from "../../../apps/fieldops/src/mobile-route-departure";
import { confirmMobileV2Action } from "../../../apps/fieldops/src/mobile-v2-confirm";
import { MobileV2MoreScreen, type MobileV2MoreScreenProps } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { confirmMobileV2ClearDeadOutbox } from "../../../apps/fieldops/src/mobile-v2-outbox-clear-dead";
import { resolveFxButtonGeometry } from "../../../apps/fieldops/src/mobile-v2-primitives-styles";
import { MobileV2SyncQueueScreen } from "../../../apps/fieldops/src/mobile-v2-sync-queue-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { clearDeadOutboxEntries } from "../../../apps/fieldops/src/mobile-outbox-dead-clear";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const actor = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";
const org = "22222222-2222-4222-8222-222222222222";
const route = "33333333-3333-4333-8333-333333333333";
const context = { actor, scope: JSON.stringify([org, "tenant", org]) };
const departure = { routeRunId: route, routeStopId: null, taskId: null, opsSessionId: null };
const departureId = routeDepartureQueueId(context, route);
const noop = () => undefined;
const theme = MOBILE_V2_THEMES.hivis;

const device = "55555555-5555-4555-8555-555555555555";
const accept = jest.fn(async () => ({ status: "accepted", report_id: device }));

function moreProps(overrides: Partial<MobileV2MoreScreenProps>): MobileV2MoreScreenProps {
  return {
    theme,
    locale: "en-SA",
    timeZone: null,
    activeThemeKey: "hivis",
    availableThemeKeys: ["hivis"],
    onSelectTheme: noop,
    activeRole: "driver",
    availableRoles: ["driver"],
    onSelectRole: noop,
    capabilities: [],
    online: true,
    outbox: [{ id: "dead-1", label: "Route update", status: "failed", ageMin: 18 }],
    userName: "Driver",
    userBadge: "0001",
    ...overrides,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
});

describe("FieldOps V2 Clear dead control (#2200)", () => {
  test("the button meets the 44 px tap target", () => {
    expect(resolveFxButtonGeometry("md").height).toBeGreaterThanOrEqual(44);
  });

  test("More: tap, confirm, and the dead departure is cleared so departure can queue again", async () => {
    const store = createMemoryOutboxStore();
    const outbox = createOutbox(store);
    await enqueueRouteDeparture(outbox, context, departure, "Request departure");
    await outbox.sync(async () => { throw new Error("route_not_ready"); }, { shouldRetry: () => false });
    expect(routeDepartureRequestState(await outbox.get(departureId))).toBe("blocked");

    const confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
    const onRetained = jest.fn();
    const onClearDead = () => confirmMobileV2ClearDeadOutbox({
      copy: EN_STRINGS.outbox,
      confirm: confirmMobileV2Action,
      clear: () => clearDeadOutboxEntries(store, device, accept),
      lock: { current: false },
      onRetained,
    });
    render(React.createElement(MobileV2MoreScreen, moreProps({ onClearDead })));

    const button = screen.getByRole("button", { name: EN_STRINGS.outbox.clearDead });
    expect(button.getAttribute("data-testid")).toBe("mobile-v2-more-outbox-clear-dead");
    expect(button.textContent).toContain(EN_STRINGS.outbox.clearDead);
    fireEvent.click(button);
    await flush();

    expect(confirmSpy).toHaveBeenCalledWith(`${EN_STRINGS.outbox.clearDeadConfirmTitle}\n\n${EN_STRINGS.outbox.clearDeadConfirm}`);
    expect(onRetained).not.toHaveBeenCalled();
    expect(await store.get(departureId)).toBeNull();
    expect(routeDepartureRequestState(await outbox.get(departureId))).toBe("none");
    const requeued = await enqueueRouteDeparture(outbox, context, departure, "Request departure");
    expect(routeDepartureRequestState(requeued)).toBe("pending");
  });

  test("More: declining the confirm keeps the dead departure", async () => {
    const store = createMemoryOutboxStore();
    const outbox = createOutbox(store);
    await enqueueRouteDeparture(outbox, context, departure, "Request departure");
    await outbox.sync(async () => { throw new Error("route_not_ready"); }, { shouldRetry: () => false });
    jest.spyOn(window, "confirm").mockReturnValue(false);
    const clear = jest.fn(() => clearDeadOutboxEntries(store, device, accept));
    const onClearDead = () => confirmMobileV2ClearDeadOutbox({
      copy: EN_STRINGS.outbox, confirm: confirmMobileV2Action, clear, lock: { current: false }, onRetained: jest.fn(),
    });
    render(React.createElement(MobileV2MoreScreen, moreProps({ onClearDead })));
    fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.outbox.clearDead }));
    await flush();
    expect(clear).not.toHaveBeenCalled();
    expect(routeDepartureRequestState(await outbox.get(departureId))).toBe("blocked");
  });

  test("More: no button without dead entries, and a disabled one while clearing", () => {
    const view = render(React.createElement(MobileV2MoreScreen, moreProps({})));
    expect(screen.queryByRole("button", { name: EN_STRINGS.outbox.clearDead })).toBeNull();
    view.unmount();

    const onClearDead = jest.fn();
    render(React.createElement(MobileV2MoreScreen, moreProps({ onClearDead, clearingDead: true })));
    const button = screen.getByRole("button", { name: EN_STRINGS.outbox.clearDead });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(onClearDead).not.toHaveBeenCalled();
  });

  test("More: Arabic shows the Arabic label", () => {
    const onClearDead = jest.fn();
    render(React.createElement(MobileV2MoreScreen, moreProps({ locale: "ar-SA", onClearDead })));
    const button = screen.getByRole("button", { name: AR_STRINGS.outbox.clearDead });
    expect(button.textContent).toContain(AR_STRINGS.outbox.clearDead);
    fireEvent.click(button);
    expect(onClearDead).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["en-SA", EN_STRINGS.outbox.clearDead],
    ["ar-SA", AR_STRINGS.outbox.clearDead],
  ] as const)("Sync queue shows Clear dead in %s only when wired", (locale, label) => {
    const queue = [{ id: "sq-dead", kind: "stop.update" as const, stopId: "MX-1", atMs: Date.parse("2026-12-08T10:00:00Z"), status: "failed" as const, retryCount: 5 }];
    const base = { theme, locale, timeZone: "Asia/Riyadh", queue, connectivity: "online" as const, lastSyncMs: null };
    const view = render(React.createElement(MobileV2SyncQueueScreen, base));
    expect(screen.queryByRole("button", { name: label })).toBeNull();
    view.unmount();

    const onClearDead = jest.fn();
    render(React.createElement(MobileV2SyncQueueScreen, { ...base, onClearDead }));
    const button = screen.getByRole("button", { name: label });
    expect(button.getAttribute("data-testid")).toBe("mobile-v2-sync-queue-clear-dead");
    fireEvent.click(button);
    expect(onClearDead).toHaveBeenCalledTimes(1);
  });
});
