// Saved list views can hold customer names and phone numbers, so they stay with the person and organization.
import userEvent from "@testing-library/user-event";
import { screen } from "@testing-library/react";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { listPrefsKey } from "../../apps/portal/app/_kit/list-prefs-key";
import { Workbench } from "../../apps/portal/app/_kit/workbench";
import { loadMessages } from "../../apps/portal/i18n";
import { renderWithIntl } from "./test-utils";

const view = JSON.stringify({ views: [{ name: "Call 0500000001", filters: {} }] });

async function openList(userId: string | null, organizationId: string) {
  return renderWithIntl(
    <PortalContextProvider
      value={{
        basePath: "/portal",
        userId,
        timeZone: "Asia/Riyadh",
        organization: { id: organizationId, name: null },
        scopeType: "tenant",
        scopeId: null,
        capabilities: [],
      }}
    >
      <Workbench
        id="people"
        label="People"
        source={{ rows: [{ id: "1", name: "Sample" }] }}
        columns={[{ key: "name", label: "Name" }]}
        rowId={(row) => String(row.id)}
        title={(row) => String(row.name)}
      />
    </PortalContextProvider>,
    { locale: "en", messages: (await loadMessages("en")) as Record<string, unknown> },
  );
}

const savedView = () => screen.queryByRole("button", { name: "Call 0500000001" });

beforeEach(() => window.localStorage.clear());

test("shows a saved view only to the person and organization that saved it", async () => {
  window.localStorage.setItem(listPrefsKey("user-a", "org-a", "people")!, view);

  const own = await openList("user-a", "org-a");
  expect(savedView()).not.toBeNull();
  own.unmount();
  for (const [user, organization] of [["user-b", "org-a"], ["user-a", "org-b"], [null, "org-a"]] as const) {
    const other = await openList(user, organization);
    expect(savedView()).toBeNull();
    other.unmount();
  }
});

test("deletes choices saved without an owner instead of giving them to the next person", async () => {
  window.localStorage.setItem("masarx.portal.list.people", view);
  await openList("user-b", "org-b");
  expect(savedView()).toBeNull();
  expect(window.localStorage.getItem("masarx.portal.list.people")).toBeNull();
});

test("keeps a new choice under the person's own key", async () => {
  await openList("user-a", "org-a");
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /row height/i }));
  await user.click(await screen.findByRole("menuitemradio", { name: /compact/i }));
  expect(Object.keys(window.localStorage)).toEqual([listPrefsKey("user-a", "org-a", "people")]);
});
