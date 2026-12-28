jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("next/headers", () => ({ cookies: jest.fn(async () => ({ get: () => undefined })) }));
jest.mock("@masarx/auth/server", () => ({ createServerClient: jest.fn() }));
jest.mock("@masarx/ui", () => ({
  createUiTranslator: jest.requireActual("../../../packages/ui/src/i18n").createUiTranslator,
}));

import { revalidatePath } from "next/cache";
import { createServerClient } from "@masarx/auth/server";
import { changeShipment } from "../../../apps/portal/app/operations/shipment-amend-cancel/_parts/actions";

const SHIPMENT = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";

describe("changeShipment route freeze handling", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function formData(fields: Record<string, string>) {
    const data = new FormData();
    data.set("shipment_id", SHIPMENT);
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return data;
  }

  it("revalidates and returns routeFrozen when options report a frozen route", async () => {
    const rpc = jest.fn(async (name: string) => {
      if (name === "shipment_amend_cancel_options_v1") {
        return { data: { operations: { cancel: { allowed: false, reason: "shipment_route_frozen" } } }, error: null };
      }
      throw new Error(`Unexpected RPC: ${name}`);
    });
    jest.mocked(createServerClient).mockReturnValue({ schema: () => ({ rpc }) } as never);

    await expect(changeShipment({ status: "idle" }, formData({ operation: "cancel" }))).resolves.toEqual({
      status: "error",
      operation: "cancel",
      code: "routeFrozen",
    });
    expect(revalidatePath).toHaveBeenCalledWith("/operations/shipment-amend-cancel");
  });

  it("revalidates and returns routeFrozen when the mutation RPC refuses after freeze", async () => {
    const rpc = jest.fn(async (name: string) => {
      if (name === "shipment_amend_cancel_options_v1") {
        return { data: { operations: { cancel: { allowed: true } } }, error: null };
      }
      if (name === "shipment_amend_cancel_v1") {
        return { data: { ok: false, error: { code: "shipment_route_frozen" } }, error: null };
      }
      throw new Error(`Unexpected RPC: ${name}`);
    });
    jest.mocked(createServerClient).mockReturnValue({ schema: () => ({ rpc }) } as never);

    await expect(changeShipment({ status: "idle" }, formData({ operation: "cancel", reason: "Too late" }))).resolves.toEqual({
      status: "error",
      operation: "cancel",
      code: "routeFrozen",
    });
    expect(revalidatePath).toHaveBeenCalledWith("/operations/shipment-amend-cancel");
  });
});
