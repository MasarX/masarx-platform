import { expect as playwrightExpect, type Page } from "@playwright/test";
import { CONSOLE_SIGN_IN_REQUIRED, expectConsoleRouteState } from "../../e2e/utils/console-route-state";

jest.mock("@playwright/test", () => ({ expect: jest.fn() }));

const route = "/resources/shipments/new";
const ready = "console-shipment-manual-create-ready";
const states = { expected: ready, otherStates: "console-shipment-manual-create-error" };

type Marker = { id: string; visible: boolean };
type StateLocator = {
  matches: (marker: Marker) => boolean;
  or: (other: StateLocator) => StateLocator;
  filter: (options: { visible: boolean }) => StateLocator;
  count: () => number;
  getAttribute: () => Promise<string | null>;
  evaluateAll: (read: (elements: { getAttribute: () => string }[]) => string[]) => Promise<string[]>;
};

function pageWithMarkers(...markers: Marker[]) {
  function locator(matches: StateLocator["matches"]): StateLocator {
    return {
      matches,
      or: (other) => locator((marker) => matches(marker) || other.matches(marker)),
      filter: ({ visible }) => locator((marker) => matches(marker) && marker.visible === visible),
      count: () => markers.filter(matches).length,
      getAttribute: async () => markers.find(matches)?.id ?? null,
      evaluateAll: async (read) =>
        read(markers.filter(matches).map(({ id }) => ({ getAttribute: () => id }))),
    };
  }
  jest.mocked(playwrightExpect).mockImplementation(((landed: StateLocator) => ({
    toHaveCount: async (count: number) => expect(landed.count()).toBe(count),
  })) as unknown as typeof playwrightExpect);
  return {
    getByTestId: (testId: string | RegExp) => locator(({ id }) =>
      typeof testId === "string" ? id === testId : testId.test(id),
    ),
  } as unknown as Page;
}

test("requires one visible ready marker and ignores hidden states", async () => {
  const page = pageWithMarkers({ id: ready, visible: true }, { id: "route-error-page", visible: false });
  await expect(expectConsoleRouteState(page, route, states)).resolves.toBe(ready);
});

test.each(["route-error-page", "console-context-unavailable", "console-missing-env", "console-auth-required", states.otherStates])(
  "names %s and the route in a readiness failure",
  async (id) => {
    const page = pageWithMarkers({ id, visible: true });
    await expect(expectConsoleRouteState(page, route, states))
      .rejects.toThrow(`Console ${route}: expected ${ready}, reached ${id}`);
  },
);

test("treats the context gate and its reload control as a single route state", async () => {
  const page = pageWithMarkers(
    { id: "console-context-unavailable", visible: true },
    { id: "app-error-reload", visible: true },
  );
  await expect(expectConsoleRouteState(page, route, states))
    .rejects.toThrow(`Console ${route}: expected ${ready}, reached console-context-unavailable`);
});

test("returns the sign-in gate for a caller that expects it", async () => {
  const page = pageWithMarkers({ id: CONSOLE_SIGN_IN_REQUIRED, visible: true });
  await expect(expectConsoleRouteState(page, route, {
    ...states, expected: [ready, CONSOLE_SIGN_IN_REQUIRED],
  })).resolves.toBe(CONSOLE_SIGN_IN_REQUIRED);
});

test("requires the sign-in gate on a protected route in the signed-out sweep", async () => {
  const page = pageWithMarkers({ id: ready, visible: true });
  await expect(expectConsoleRouteState(page, route, {
    expected: CONSOLE_SIGN_IN_REQUIRED, otherStates: /^console-.*-ready$/,
  })).rejects.toThrow(`Console ${route}: expected ${CONSOLE_SIGN_IN_REQUIRED}, reached ${ready}`);
});

test("diagnoses missing and competing settled states", async () => {
  await expect(expectConsoleRouteState(pageWithMarkers(), route, states))
    .rejects.toThrow(`Console ${route}: expected one settled state, reached no settled state`);

  const page = pageWithMarkers({ id: ready, visible: true }, { id: "route-error-page", visible: true });
  await expect(expectConsoleRouteState(page, route, states))
    .rejects.toThrow(`Console ${route}: expected one settled state, reached ${ready}, route-error-page`);
});
