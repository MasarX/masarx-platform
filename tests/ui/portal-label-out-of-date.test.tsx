const mockRpc = jest.fn();
const mockClient = {
  rpc: mockRpc,
  me: async () => ({
    capabilities: ["label_design.read", "label_design.write"],
  }),
  listResource: async () => ({ items: [], total: 0 }),
};
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => mockClient,
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: jest.fn() }) }));
jest.mock("@masarx/auth/browser", () => ({
  createBrowserClient: () => ({
    auth: { getSession: async () => ({ data: { session: null } }) },
  }),
}));

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { PortalRecovery } from "../../apps/portal/app/billing/recovery";
import { Designer } from "../../apps/portal/app/labels/designer/_parts/designer";
import { renderPortal } from "./portal-test-utils";

const draft = (id: string, superseded_at: string | null) => ({
  id,
  scope_type: "tenant",
  scope_id: "org-1",
  label_type: "shipping",
  draft_name: id,
  draft_value: { templates: { shipping: { page: {}, blocks: [] } } },
  status: "draft",
  superseded_at,
});

function serve(rows: ReturnType<typeof draft>[]) {
  mockRpc.mockReset().mockImplementation(async (name: string) => {
    if (name === "label_designer_whoami")
      return {
        ok: true,
        organization_id: "org-1",
        can_read: true,
        can_write: true,
      };
    if (name === "label_designer_list_drafts")
      return {
        ok: true,
        drafts: rows,
        label_types: [{ value: "shipping", label: "Shipping" }],
      };
    if (name === "label_designer_create_draft") {
      rows.unshift(draft("new", null));
      return { ok: true, draft: rows[0] };
    }
    if (name === "label_designer_archive_draft") {
      Object.assign(
        rows.find((row) => row.id === "old")!,
        { status: "archived", superseded_at: null },
      );
      return { ok: true };
    }
    return { ok: true, value: {}, assets: [] };
  });
}

const open = (locale: "en" | "ar", id: string) =>
  renderPortal(
    <Designer testIdPrefix="labels" searchParams={{ draft_id: id }} />,
    { locale },
  );

test("a current draft has no notice", async () => {
  serve([draft("current", null)]);
  await open("en", "current");
  await screen.findByTestId("labels-publish-draft");
  expect(screen.queryByTestId("labels-out-of-date")).toBeNull();
});

test.each([
  [
    "en" as const,
    "This draft is older than the design in use",
    "Continue in a new draft",
  ],
  [
    "ar" as const,
    "هذه المسودة أقدم من التصميم المستخدم",
    "المتابعة في مسودة جديدة",
  ],
])(
  "an older draft offers a new one and the notice clears (%s)",
  async (locale, title, action) => {
    serve([draft("old", "2026-12-10T00:00:00Z")]);
    await open(locale, "old");
    const notice = await screen.findByTestId("labels-out-of-date");
    expect(notice).toHaveTextContent(title);
    fireEvent.click(within(notice).getByRole("button", { name: action }));
    await waitFor(() =>
      expect(mockRpc).toHaveBeenCalledWith(
        "label_designer_archive_draft",
        expect.objectContaining({ p_draft_id: "old" }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("labels-out-of-date")).toBeNull(),
    );
  },
);

test.each(["ctrlKey", "metaKey"])("restriction removes the designer's window save shortcut (%s)", async modifier => {
  serve([draft("current", null)]);
  function Page() {
    const [blocked, restrict] = useState(false);
    return <>
      <button onClick={() => restrict(true)}>Restrict</button>
      <PortalRecovery access={{ scope: null, state: blocked ? "past_due" : "healthy", canRead: false, canManage: false }}>
        <Designer testIdPrefix="labels" searchParams={{ draft_id: "current" }} />
      </PortalRecovery>
    </>;
  }
  await renderPortal(<Page />);
  await screen.findByTestId("labels-publish-draft");
  const save = () => fireEvent.keyDown(window, { key: "s", [modifier]: true });
  const updates = () => mockRpc.mock.calls.filter(([name]) => name === "label_designer_update_draft");
  save();
  await waitFor(() => expect(updates()).toHaveLength(1));
  await act(async () => { fireEvent.click(screen.getByText("Restrict")); });
  save();
  expect(updates()).toHaveLength(1);
  expect(screen.queryByTestId("labels-publish-draft")).toBeNull();
});
