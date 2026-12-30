const client = {
  savedViews: jest.fn(),
  saveView: jest.fn(),
  deleteView: jest.fn(),
  setDefaultView: jest.fn(),
  listResource: jest.fn(),
};
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => client,
}));

import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Workbench } from "../../apps/portal/app/_kit/workbench";
import { SAVED_VIEWS_REQUEST_TIMEOUT_MS } from "../../apps/portal/app/_kit/saved-views";
import { renderPortal } from "./portal-test-utils";

const KEY = "portal:resource.parcels";
const rows = [
  { id: "1", name: "Alpha", city: "Riyadh" },
  { id: "2", name: "Beta", city: "Jeddah" },
];
const mine = {
  id: "v1",
  name: "Riyadh only",
  config: {
    view: "",
    q: "",
    filters: { city: ["Riyadh"] },
    sort: { direction: "desc", key: "name" },
    hidden: ["city"],
  },
  is_shared: false,
  is_own: true,
};
const open = (locale: "en" | "ar" = "en") =>
  renderPortal(
    <Workbench
      id="resource.parcels"
      label="Parcels"
      source={{ rows }}
      columns={[
        { key: "name", label: "Name", sortable: true },
        { key: "city", label: "City" },
      ]}
      filters={[{ key: "city", label: "City" }]}
      rowId={(row) => String(row.id)}
      title={(row) => String(row.name)}
    />,
    { locale },
  );
const answer = (views: object[], more: object = {}) =>
  client.savedViews.mockResolvedValue({
    views,
    default_view_id: null,
    can_share: false,
    ...more,
  });

beforeEach(() => {
  for (const fn of Object.values(client)) fn.mockReset().mockResolvedValue({});
  window.localStorage.clear();
  window.history.replaceState(null, "", "/portal/parcels");
});

describe("saved views in Portal lists", () => {
  test("a new view keeps the filters and the columns with the person's account", async () => {
    answer([]);
    window.history.replaceState(null, "", "/portal/parcels?f.city=Riyadh");
    await open();
    await waitFor(() =>
      expect(client.savedViews).toHaveBeenCalledWith(
        KEY,
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS,
        }),
      ),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Save view" }),
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "View name" }),
      "Mine{Enter}",
    );
    await waitFor(() => expect(client.saveView).toHaveBeenCalledTimes(1));
    expect(client.saveView).toHaveBeenCalledWith(
      KEY,
      {
        name: "Mine",
        config: {
          view: "",
          q: "",
          filters: { city: ["Riyadh"] },
          sort: null,
          hidden: [],
          density: "comfortable",
          group: null,
        },
      },
      { timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS },
    );
    expect(
      window.localStorage.getItem("masarx.portal.list.resource.parcels") ?? "",
    ).not.toContain("Mine");
  });

  test("a view opens with its filters and columns, and sharing needs the server's word", async () => {
    answer([mine]);
    await open();
    await userEvent.click(
      await screen.findByRole("button", { name: "Riyadh only" }),
    );
    expect(screen.queryByText("Beta")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "City" })).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Options for Riyadh only" }),
    );
    expect(screen.queryByText("Share with your organization")).toBeNull();
    await userEvent.click(
      await screen.findByText("Open the list with this view"),
    );
    await waitFor(() =>
      expect(client.setDefaultView).toHaveBeenCalledWith(KEY, "v1", {
        timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS,
      }),
    );
  });

  test("deleting an own view uses the bounded request path", async () => {
    answer([mine]);
    await open();
    await userEvent.click(
      await screen.findByRole("button", { name: "Riyadh only" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Options for Riyadh only" }),
    );
    await userEvent.click(screen.getByText("Delete"));
    await waitFor(() =>
      expect(client.deleteView).toHaveBeenCalledWith("v1", {
        timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS,
      }),
    );
  });

  test("a person who may share sends only that change", async () => {
    answer([mine], { can_share: true });
    await open();
    await userEvent.click(
      await screen.findByRole("button", { name: "Riyadh only" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Options for Riyadh only" }),
    );
    await userEvent.click(
      await screen.findByText("Share with your organization"),
    );
    await waitFor(() =>
      expect(client.saveView).toHaveBeenCalledWith(
        KEY,
        { view_id: "v1", shared: true },
        { timeoutMs: SAVED_VIEWS_REQUEST_TIMEOUT_MS },
      ),
    );
  });

  test("the chosen view opens first, but an address with filters wins", async () => {
    answer([mine], { default_view_id: "v1" });
    const { unmount } = await open();
    await waitFor(() => expect(screen.queryByText("Beta")).toBeNull());
    unmount();
    window.history.replaceState(null, "", "/portal/parcels?f.city=Jeddah");
    await open();
    await screen.findByRole("button", { name: "Riyadh only" });
    expect(screen.getByText("Beta")).toBeTruthy();
  });

  test("a colleague's view can be used but not deleted, and a refusal is in words", async () => {
    answer([
      { ...mine, is_own: false, is_shared: true, owner_name: "Example Person" },
    ]);
    client.setDefaultView.mockRejectedValue(new Error("saved_view_not_found"));
    await open();
    await userEvent.click(
      await screen.findByRole("button", { name: "Riyadh only" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Options for Riyadh only" }),
    );
    expect(await screen.findByText("Shared by Example Person")).toBeTruthy();
    expect(screen.queryByText("Delete")).toBeNull();
    await userEvent.click(screen.getByText("Open the list with this view"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This view is no longer available. Reload the page.",
    );
  });

  test("views stay in this browser while the server cannot answer", async () => {
    client.savedViews.mockRejectedValue(new Error("offline"));
    window.history.replaceState(null, "", "/portal/parcels?f.city=Riyadh");
    await open();
    await userEvent.click(
      await screen.findByRole("button", { name: "Save view" }),
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "View name" }),
      "Local{Enter}",
    );
    expect(await screen.findByRole("button", { name: "Local" })).toBeTruthy();
    expect(client.saveView).not.toHaveBeenCalled();
  });

  test("the choices are in Arabic", async () => {
    answer([mine], { can_share: true });
    await open("ar");
    await userEvent.click(
      await screen.findByRole("button", { name: "Riyadh only" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "خيارات Riyadh only" }),
    );
    expect(await screen.findByText("مشاركة مع مؤسستك")).toBeTruthy();
    expect(screen.getByText("فتح القائمة بهذا العرض")).toBeTruthy();
  });

  test("an existing saved view with the same sort suppresses Save view until changed", async () => {
    const existingSortView = {
      id: "v-sort-1",
      name: "Existing Ascending",
      config: {
        view: "",
        q: "",
        filters: {},
        sort: { key: "name", direction: "asc" },
      },
      is_shared: false,
      is_own: true,
    };
    answer([existingSortView]);
    await open();
    await screen.findByRole("button", { name: "Existing Ascending" });

    // Selecting the exact sort of an existing saved view activates it and hides "Save view".
    await userEvent.click(screen.getByRole("button", { name: "Sort" }));
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: "Name: Ascending" }),
    );
    await userEvent.keyboard("{Escape}");
    expect(
      screen
        .getByRole("button", { name: "Existing Ascending" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(screen.queryByRole("button", { name: "Save view" })).toBeNull();

    // Selecting an unused sort direction makes "Save view" available again.
    await userEvent.click(screen.getByRole("button", { name: /^Sort/ }));
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: "Name: Descending" }),
    );
    await userEvent.keyboard("{Escape}");
    expect(
      await screen.findByRole("button", { name: "Save view" }),
    ).toBeTruthy();
  });
});
