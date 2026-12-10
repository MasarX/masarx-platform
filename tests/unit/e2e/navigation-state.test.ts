import { runInNewContext } from "node:vm";
import type { Page } from "@playwright/test";
import {
  readNavigationStateSnapshots,
  waitForCollapsedSectionPersisted,
  waitForExpandedSectionPersisted,
} from "../../e2e/utils/navigation-state";

const email = "primary@example.test";
const userId = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";
const storageKey = `masarx:navigation:v2:console:${userId}`;
const collapseKey = "dashboard.health";
let stored: Record<string, string>;

function evaluate(fn: { toString(): string }, arg: unknown) {
  return runInNewContext(`(${fn.toString()})(arg)`, {
    arg,
    window: { localStorage: { ...stored, getItem: (key: string) => stored[key] ?? null } },
  });
}

function createPage(user: { id?: string; email: string } = { id: userId, email }) {
  const waitForFunction = jest.fn(async () => undefined);
  const page = {
    context: () => ({
      cookies: async () => [{
        name: "sb-test-auth-token",
        value: JSON.stringify({ access_token: "test-token", user }),
      }],
    }),
    waitForFunction,
    evaluate: async (fn: { toString(): string }, arg: unknown) => evaluate(fn, arg),
  } as unknown as Page;
  return { page, waitForFunction };
}

beforeEach(() => { stored = {}; });

test("only the expected authenticated user's exact key can satisfy persistence", async () => {
  const { page, waitForFunction } = createPage();
  const collapsed = JSON.stringify({ collapsedSections: [collapseKey] });
  stored["masarx:navigation:v2:console:other-user"] = collapsed;
  stored["masarx:navigation:v2:console:anonymous"] = collapsed;
  stored[`masarx:navigation:v2:portal:${userId}`] = collapsed;

  await waitForCollapsedSectionPersisted({ page, appKey: "console", email, collapseKey });

  const [check, arg, options] = waitForFunction.mock.calls[0] as unknown as [
    (arg: { storageKey: string; collapseKey: string }) => boolean,
    { storageKey: string; collapseKey: string },
    { timeout: number },
  ];
  expect(arg).toEqual({ storageKey, collapseKey });
  expect(options).toEqual({ timeout: 10_000 });
  expect(evaluate(check, arg)).toBe(false);
  stored[storageKey] = "invalid-json";
  expect(evaluate(check, arg)).toBe(false);
  stored[storageKey] = JSON.stringify({ collapsedSections: [] });
  expect(evaluate(check, arg)).toBe(false);
  stored[storageKey] = JSON.stringify({ collapsedSections: "dashboard.health" });
  expect(evaluate(check, arg)).toBe(false);
  stored[storageKey] = collapsed;
  expect(evaluate(check, arg)).toBe(true);
});

test.each([
  { id: "other-user", email: "other@example.test" },
  { email },
])("rejects an absent expected user ID before polling (%p)", async (user) => {
  const { page, waitForFunction } = createPage(user);
  await expect(waitForCollapsedSectionPersisted({
    page, appKey: "console", email, collapseKey,
  })).rejects.toThrow("Expected authenticated navigation preference user is missing.");
  expect(waitForFunction).not.toHaveBeenCalled();
});

test("snapshot reads preserve all app users and malformed stored values", async () => {
  const { page } = createPage();
  const otherKey = "masarx:navigation:v2:console:other-user";
  stored[storageKey] = JSON.stringify({ collapsedSections: [collapseKey] });
  stored[otherKey] = "invalid-json";
  stored["masarx:navigation:v2:console:empty"] = "";
  stored[`masarx:navigation:v2:portal:${userId}`] = "{}";
  expect(await readNavigationStateSnapshots({ page, appKey: "console" })).toEqual([
    { key: storageKey, value: { collapsedSections: [collapseKey] } },
    { key: otherKey, value: "invalid-json" },
  ]);
});

// #2264: a section that starts collapsed stores the user's opening under expandedSections.
const detailsKey = "dashboard.details";

// Polls the in-page check once, as Playwright would before its timeout, and rejects when it never passes.
function pollOnce(waitForFunction: jest.Mock) {
  waitForFunction.mockImplementation(async (fn: { toString(): string }, arg: unknown) => {
    if (!evaluate(fn, arg)) throw new Error("page.waitForFunction: Timeout 10000ms exceeded.");
  });
}

test("expanded persistence resolves once the expected user's own key stores the opening", async () => {
  const { page, waitForFunction } = createPage();
  pollOnce(waitForFunction);
  const expanded = JSON.stringify({ expandedSections: [detailsKey] });
  stored["masarx:navigation:v2:console:other-user"] = expanded;
  stored[`masarx:navigation:v2:portal:${userId}`] = expanded;
  stored[storageKey] = expanded;

  await waitForExpandedSectionPersisted({ page, appKey: "console", email, collapseKey: detailsKey });

  const [check, arg, options] = waitForFunction.mock.calls[0] as unknown as [
    (arg: { storageKey: string; collapseKey: string }) => boolean,
    { storageKey: string; collapseKey: string },
    { timeout: number },
  ];
  expect(arg).toEqual({ storageKey, collapseKey: detailsKey });
  expect(options).toEqual({ timeout: 10_000 });
  expect(evaluate(check, arg)).toBe(true);
  delete stored[storageKey];
  expect(evaluate(check, arg)).toBe(false);
  stored[storageKey] = "invalid-json";
  expect(evaluate(check, arg)).toBe(false);
  stored[storageKey] = JSON.stringify({ expandedSections: detailsKey });
  expect(evaluate(check, arg)).toBe(false);
});

test.each([
  ["no stored state", undefined],
  ["no expandedSections", JSON.stringify({ collapsedSections: [] })],
  ["the key missing from expandedSections", JSON.stringify({ expandedSections: ["dashboard.other"] })],
  ["the key only under collapsedSections", JSON.stringify({ collapsedSections: [detailsKey], expandedSections: [] })],
])("expanded persistence times out with %s", async (_case, value) => {
  const { page, waitForFunction } = createPage();
  pollOnce(waitForFunction);
  if (value !== undefined) stored[storageKey] = value;

  await expect(waitForExpandedSectionPersisted({
    page, appKey: "console", email, collapseKey: detailsKey,
  })).rejects.toThrow("Timeout 10000ms exceeded.");
  expect(waitForFunction).toHaveBeenCalledTimes(1);
});

test.each([
  { id: "other-user", email: "other@example.test" },
  { email },
])("expanded persistence rejects an absent expected user ID before polling (%p)", async (user) => {
  const { page, waitForFunction } = createPage(user);
  stored[storageKey] = JSON.stringify({ expandedSections: [detailsKey] });
  await expect(waitForExpandedSectionPersisted({
    page, appKey: "console", email, collapseKey: detailsKey,
  })).rejects.toThrow("Expected authenticated navigation preference user is missing.");
  expect(waitForFunction).not.toHaveBeenCalled();
});
