import { createUiClient } from "@masarx/api";
import {
  find,
  inTypedOrder,
  unmatched,
} from "../../../apps/portal/app/tracking/_parts/lookup";

jest.mock("@masarx/api", () => ({ createUiClient: jest.fn() }));

const mockedCreateUiClient = createUiClient as unknown as jest.Mock;

const lookup = { resource: "shipments", filterKey: "identifier" };
const shipment = (id: string, tracking_number?: string) => ({
  id,
  ...(tracking_number ? { tracking_number } : {}),
  recipient_id: `recipient-${id}`,
});

describe("portal tracking identifier resolution", () => {
  beforeEach(() => jest.resetAllMocks());

  it("classifies canonical, reference alias, and nonexistent inputs independently", async () => {
    const listResource = jest.fn(
      async (resource: string, filters: Record<string, unknown>) => {
        if (
          resource === "shipments" &&
          JSON.stringify(filters).includes("TRK-1")
        ) {
          return { items: [shipment("shipment-1", "TRK-1")], total: 1 };
        }
        if (resource === "shipment_reference_numbers") {
          return {
            items: [{ shipment_id: "shipment-1", reference_value: "ALIAS-1" }],
            total: 1,
          };
        }
        return { items: [], total: 0 };
      },
    );
    mockedCreateUiClient.mockReturnValue({ listResource });

    const result = await find(lookup, ["TRK-1", "ALIAS-1", "NOPE"]);

    expect(result.rows.map((row) => row.id)).toEqual(["shipment-1"]);
    expect(result.missing).toEqual(["NOPE"]);
    expect(listResource.mock.calls.map(([resource]) => resource)).toEqual([
      "shipments",
      "shipment_reference_numbers",
      "shipments",
    ]);
  });

  it("orders alias-only rows by their typed inputs", async () => {
    const rows = [shipment("shipment-b"), shipment("shipment-a")];
    const listResource = jest.fn(async (resource: string) => {
      if (resource === "shipments") return { items: rows, total: rows.length };
      return {
        items: [
          { shipment_id: "shipment-a", reference_value: "ALIAS-A" },
          { shipment_id: "shipment-b", reference_value: "ALIAS-B" },
        ],
        total: 2,
      };
    });
    mockedCreateUiClient.mockReturnValue({ listResource });

    const result = await find(lookup, ["ALIAS-A", "ALIAS-B"]);

    expect(result.rows.map((row) => row.id)).toEqual([
      "shipment-a",
      "shipment-b",
    ]);
    expect(result.missing).toEqual([]);
    expect(listResource).toHaveBeenCalledTimes(2);
  });

  it("keeps successful fallback matches when another resolver read fails", async () => {
    const listResource = jest.fn(
      async (resource: string, filters: Record<string, unknown>) => {
        if (resource === "shipment_reference_numbers")
          return { items: [], total: 0 };
        const text = JSON.stringify(filters);
        if (text.includes("GOOD"))
          return { items: [shipment("shipment-good", "GOOD")], total: 1 };
        if (text.includes("BROKEN"))
          throw new Error("temporary resolver failure");
        return { items: [], total: 0 };
      },
    );
    mockedCreateUiClient.mockReturnValue({ listResource });

    const result = await find(lookup, ["GOOD", "BROKEN", "ABSENT"]);

    expect(result.rows.map((row) => row.id)).toEqual(["shipment-good"]);
    expect(result.missing).toEqual(["BROKEN", "ABSENT"]);
    expect(result).toBeDefined();
  });

  it("uses one reference batch for fifty alias inputs instead of one request per input", async () => {
    const inputs = Array.from({ length: 50 }, (_, index) => `ALIAS-${index}`);
    const rows = inputs.map((_, index) => shipment(`shipment-${index}`));
    const listResource = jest.fn(async (resource: string) => {
      if (resource === "shipments") return { items: rows, total: rows.length };
      return {
        items: inputs.map((reference_value, index) => ({
          shipment_id: `shipment-${index}`,
          reference_value,
        })),
        total: inputs.length,
      };
    });
    mockedCreateUiClient.mockReturnValue({ listResource });

    const result = await find(lookup, inputs);

    expect(result.missing).toEqual([]);
    expect(listResource).toHaveBeenCalledTimes(2);
    expect(listResource.mock.calls.map(([resource]) => resource)).toEqual([
      "shipments",
      "shipment_reference_numbers",
    ]);
  });
});

describe("portal tracking lookup helpers", () => {
  it("recognizes the system reference in the same field set as the resolver", () => {
    expect(
      unmatched(
        ["SYS-1"],
        [{ id: "shipment-1", lmd_system_reference: "SYS-1" }],
      ),
    ).toEqual([]);
  });

  it("uses explicit alias matches when rows have no canonical identifier fields", () => {
    const rows = [{ id: "a" }, { id: "b" }];
    expect(
      inTypedOrder(
        ["ALIAS-B", "ALIAS-A"],
        rows,
        new Map([
          ["a", 1],
          ["b", 0],
        ]),
      ).map((row) => row.id),
    ).toEqual(["b", "a"]);
  });
});
