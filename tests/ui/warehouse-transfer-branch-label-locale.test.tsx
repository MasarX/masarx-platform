// #1446: a branch option shows "name | code". The divider stays, and in Arabic each field
// is a first-strong isolate (U+2068..U+2069) so a Latin code keeps its place beside an
// Arabic name, as resource-lookup-utils does.
import * as React from "react";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WarehouseTransferManifestCreateForm } from "../../packages/ui/src/warehouse-transfer-manifest-create-form";
import { renderWithIntl } from "./test-utils";

const listResource = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock("@masarx/api", () => {
  const actual = jest.requireActual("@masarx/api");
  return {
    ...actual,
    createUiClient: () => ({ createWarehouseTransferManifest: jest.fn(), listResource }),
    isRetriableNetworkError: () => false,
    isRetriableSupabaseError: () => false,
  };
});

jest.mock("../../packages/ui/src/use-unsaved-changes", () => ({
  useUnsavedChangesGuard: () => undefined,
}));

const originalLocale = process.env.NEXT_PUBLIC_LOCALE;
afterEach(() => {
  if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
});

async function expectBranchOption(locale: "en" | "ar", control: string, name: string, expected: string) {
  process.env.NEXT_PUBLIC_LOCALE = locale;
  listResource.mockReset().mockImplementation(async (resource: string) => ({
    items: resource === "branches" ? [{ id: "branch-a", name, code: "SITE-A" }] : [],
  }));
  const user = userEvent.setup();
  renderWithIntl(
    <WarehouseTransferManifestCreateForm
      appBasePath="/console"
      organizationId="org-1"
      accessScope={{ scope_type: "tenant", scope_id: "tenant-1" }}
      capabilities={["*"]}
      capabilityWrite="warehouse_transfers.write"
    />
  );
  await user.click(screen.getByRole("combobox", { name: control }));
  await user.type(screen.getByRole("searchbox", { name: "Search options" }), name.split(" ")[0]);
  await waitFor(() =>
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toContain(expected)
  );
}

// Expected values are hand-written literals (QA ruling on #1446), never built with the helper.
test.each([
  ["en", "Search origin branches", "Example Origin", "Example Origin | SITE-A"],
  ["ar", "ابحث في فروع المصدر", "مستودع الشمال", "\u2068مستودع الشمال\u2069 | \u2068SITE-A\u2069"],
] as const)("%s branch option keeps the divider, isolating fields in Arabic", async (locale, control, name, expected) => {
  await expectBranchOption(locale, control, name, expected);
});
