import { expect, type Page } from "@playwright/test";

export const CONSOLE_SIGN_IN_REQUIRED = "console-auth-required";
const ROUTE_ERRORS = /^(route-error-page|app-error-reload|console-(context-unavailable|missing-env))$/;

export async function expectConsoleRouteState(
  page: Page,
  route: string,
  { expected, otherStates, timeout }: {
    expected: string | readonly string[];
    otherStates: string | RegExp;
    timeout?: number;
  },
) {
  const expectedStates = typeof expected === "string" ? [expected] : expected;
  const possibleStates = page.getByTestId(ROUTE_ERRORS)
    .or(page.getByTestId(CONSOLE_SIGN_IN_REQUIRED))
    .or(page.getByTestId(otherStates));
  const landed = expectedStates
    .reduce((locator, state) => locator.or(page.getByTestId(state)), possibleStates)
    .filter({ visible: true });

  try {
    await expect(landed, `Console ${route}: expected one settled state`).toHaveCount(1, { timeout });
  } catch (cause) {
    const visible = await landed.evaluateAll(
      (elements) => elements.map((element) => element.getAttribute("data-testid")),
    ).catch(() => null);
    const reached = visible ? visible.join(", ") || "no settled state" : "a state that could not be read";
    throw new Error(
      `Console ${route}: expected one settled state, reached ${reached}`,
      { cause },
    );
  }

  const state = await landed.getAttribute("data-testid", { timeout });
  if (!state || !expectedStates.includes(state)) {
    throw new Error(`Console ${route}: expected ${expectedStates.join(" or ")}, reached ${state ?? "an unnamed state"}`);
  }
  return state;
}
