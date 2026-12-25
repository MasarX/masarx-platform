jest.mock("@masarx/api", () => ({ ...jest.requireActual("@masarx/api"), createUiClient: jest.fn() }));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { Releases } from "../../apps/portal/app/releases/_parts/releases";
import { renderPortal } from "./portal-test-utils";

const release = (version: string, published_at: string, extra = {}) => ({
  id: version,
  version,
  title: `Title ${version}`,
  title_ar: `عنوان ${version}`,
  summary: "",
  summary_ar: "",
  published_at,
  changes: [{ kind: "action", area: "portal", title: "Check labels", title_ar: "راجع الملصقات", body: "", body_ar: "" }],
  ...extra,
});
const newer = release("2.0.0", "2026-12-20T09:00:00Z");
const older = release("1.0.0", "2026-12-01T09:00:00Z");

const listReleases = jest.fn();
const markReleasesSeen = jest.fn();

beforeEach(() => {
  listReleases.mockReset();
  markReleasesSeen.mockReset().mockResolvedValue({ ok: true });
  (createUiClient as unknown as jest.Mock).mockReturnValue({ listReleases, markReleasesSeen });
});

const unread = (name = "Unread") => screen.getAllByTestId("portal-release").map((card) => within(card).queryByText(name) !== null);

test("marks what was published since the last visit, and records this visit once", async () => {
  listReleases.mockResolvedValue({ total: 2, seen_at: "2026-12-10T00:00:00Z", releases: [newer, older] });
  await renderPortal(<Releases />);
  expect(await screen.findByText("Title 2.0.0")).toBeVisible();
  expect(unread()).toEqual([true, false]);
  expect(screen.getAllByText("Action needed")).toHaveLength(2);
  await waitFor(() => expect(markReleasesSeen).toHaveBeenCalledTimes(1));
  expect(listReleases).toHaveBeenCalledTimes(1);
});

test("a first visit marks only the latest version, in Arabic too", async () => {
  listReleases.mockResolvedValue({ total: 2, seen_at: null, releases: [newer, older] });
  await renderPortal(<Releases />, { locale: "ar" });
  expect(await screen.findByText("عنوان 2.0.0")).toBeVisible();
  expect(unread("غير مقروء")).toEqual([true, false]);
  expect(screen.getAllByText("راجع الملصقات")).toHaveLength(2);
});

test("older versions load on request and keep the marks", async () => {
  listReleases
    .mockResolvedValueOnce({ total: 2, seen_at: "2026-12-10T00:00:00Z", releases: [newer] })
    .mockResolvedValueOnce({ total: 2, seen_at: "2026-12-25T00:00:00Z", releases: [older] });
  await renderPortal(<Releases />);
  fireEvent.click(await screen.findByRole("button", { name: "Show older updates" }));
  expect(await screen.findByText("Title 1.0.0")).toBeVisible();
  expect(listReleases).toHaveBeenLastCalledWith({ limit: 20, offset: 1 });
  expect(unread()).toEqual([true, false]);
  expect(screen.queryByRole("button", { name: "Show older updates" })).toBeNull();
});

test("says so when there is nothing", async () => {
  listReleases.mockResolvedValue({ total: 0, seen_at: null, releases: [] });
  await renderPortal(<Releases />);
  expect(await screen.findByText("No updates yet.")).toBeVisible();
});

test("a failed load can be tried again and is not recorded as a visit", async () => {
  listReleases.mockRejectedValue(new Error("offline"));
  await renderPortal(<Releases />);
  const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 8000 });
  expect(markReleasesSeen).not.toHaveBeenCalled();
  listReleases.mockResolvedValue({ total: 1, seen_at: null, releases: [newer] });
  fireEvent.click(retry);
  expect(await screen.findByText("Title 2.0.0")).toBeVisible();
}, 15000);
