import * as React from "react";
import { act, renderHook, screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import * as enRaw from "../../packages/config/messages/en.json";
import * as arRaw from "../../packages/config/messages/ar.json";
import { AccessPolicyEditor } from "../../packages/ui/src/access-policy-editor";
import { useResourceDelete } from "../../packages/ui/src/hooks/use-resource-delete";
import { renderWithIntl } from "./test-utils";

let mockLocale = "en";
jest.mock("@masarx/config", () => ({ ...jest.requireActual("@masarx/config"), getPublicConfig: () => ({ locale: mockLocale }) }));

type Messages = Record<string, unknown>;
type Catalog = {
  ui: {
    accessPolicyEditor: { roles: { assignedCount?: string } };
    resourceDelete?: { failed?: string };
  };
};
const catalogs = {
  en: unwrapMessagesImport(enRaw as Messages | { default: Messages }) as Catalog,
  ar: unwrapMessagesImport(arRaw as Messages | { default: Messages }) as Catalog,
};
const assignedCount = (locale: "en" | "ar") => catalogs[locale].ui.accessPolicyEditor.roles.assignedCount;
const deleteFailed = (locale: "en" | "ar") => catalogs[locale].ui.resourceDelete?.failed;

const policyWith = (capabilityKeys: string[]) => ({
  version: 1,
  capabilities: [
    { key: "shipments.read", label: "Shipments read" },
    { key: "labels.download", label: "Labels download" },
  ],
  roles: [{ key: "viewer", label: "Viewer", capability_keys: capabilityKeys }],
  assignments: {},
});

afterEach(() => {
  mockLocale = "en";
});

test("both new keys exist in English and Arabic and the Arabic is not the English", () => {
  for (const read of [assignedCount, deleteFailed]) {
    expect(typeof read("en")).toBe("string");
    expect(typeof read("ar")).toBe("string");
    expect(read("ar")).not.toBe(read("en"));
    expect(read("ar")).not.toMatch(/^[‎‏]/);
  }
  expect(assignedCount("en")).toBe("{count} assigned");
  expect(deleteFailed("en")).toBe("Delete failed");
});

describe.each(["en", "ar"] as const)("role catalog assigned count in %s", (locale) => {
  const render = (capabilityKeys: string[]) =>
    renderWithIntl(<AccessPolicyEditor policy={policyWith(capabilityKeys)} onChange={jest.fn()} testIdPrefix="policy" />, {
      locale,
      messages: catalogs[locale] as Messages,
    });

  test.each<[string[], number]>([
    [["shipments.read", "labels.download"], 2],
    [["*"], 1],
    [[], 0],
  ])("counts the selected role's capability keys %j as %i", (capabilityKeys, count) => {
    render(capabilityKeys);
    expect(screen.getByText(String(assignedCount(locale)).replace("{count}", String(count)))).toBeInTheDocument();
  });
});

describe.each(["en", "ar"] as const)("resource delete failure in %s", (locale) => {
  const run = async (failure: unknown) => {
    mockLocale = locale;
    const onDelete = jest.fn().mockRejectedValue(failure);
    const onSuccess = jest.fn();
    const { result } = renderHook(() => useResourceDelete({ resourceKey: "shipments", recordId: "rec-1", onDelete, onSuccess }));
    act(() => result.current.openConfirm());
    await act(async () => {
      await result.current.executeDelete();
    });
    expect(onDelete).toHaveBeenCalledWith("shipments", "rec-1");
    expect(onSuccess).not.toHaveBeenCalled();
    expect(result.current.confirmOpen).toBe(true);
    expect(result.current.isPending).toBe(false);
    return result.current.error;
  };

  test("shows the catalog text when the failure carries no message", async () => {
    expect(await run("rejected")).toBe(deleteFailed(locale));
  });

  test("keeps the thrown error's own message", async () => {
    expect(await run(new Error("synthetic delete failure"))).toBe("synthetic delete failure");
  });
});
