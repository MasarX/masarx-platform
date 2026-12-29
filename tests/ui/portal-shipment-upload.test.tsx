jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));
jest.mock("../../apps/portal/app/imports/new/_parts/read-file", () => ({
  readWholeFile: jest.fn(),
}));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { readWholeFile } from "../../apps/portal/app/imports/new/_parts/read-file";
import { ShipmentUpload } from "../../apps/portal/app/imports/new/_parts/shipment-upload";
import { renderPortal } from "./portal-test-utils";

const RUN_1 = "11111111-1111-4111-8111-111111111111";
const RUN_2 = "22222222-2222-4222-8222-222222222222";
const ID = "portal-resource-import";
const HEADERS = [
  "reference",
  "recipient_name",
  "recipient_phone",
  "destination_line1",
  "destination_city",
  "cod_amount",
];
const row = (n: number, cod = "") => ({
  reference: `R-${n}`,
  recipient_name: `Test Person ${n}`,
  recipient_phone: "0512345678",
  destination_line1: `Street ${n}`,
  destination_city: "Riyadh",
  cod_amount: cod,
});

const prepare = jest.fn();
const start = jest.fn();
const getRun = jest.fn();
const cancel = jest.fn();
const listResource = jest.fn();
const form = (call: number) => prepare.mock.calls[call]?.[0] as FormData;
const json = (call: number, key: string) =>
  JSON.parse(String(form(call).get(key)));

const clean = (id: string, total: number) => ({
  ok: true,
  dry_run: {
    run_id: id,
    total_rows: total,
    will_create: total,
    blocked_count: 0,
    rows: [],
  },
});
const oneBad = {
  ok: true,
  dry_run: {
    run_id: RUN_1,
    total_rows: 3,
    will_create: 2,
    blocked_count: 1,
    rows: [
      {
        row_number: 2,
        action: "block",
        diagnostics: [
          {
            code: "cod_amount_invalid",
            blocking: true,
            level: "error",
            message: "x",
            why: "",
            recommended_fix: "",
          },
        ],
      },
    ],
  },
};

function pick() {
  fireEvent.change(screen.getByTestId(`${ID}-file-input`), {
    target: { files: [new File(["x"], "orders.csv", { type: "text/csv" })] },
  });
}

describe("ShipmentUpload", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    window.history.replaceState(null, "", "/portal/imports/new");
    const all = [row(1), row(2, "abc"), row(3)];
    (readWholeFile as jest.Mock).mockResolvedValue({
      format: "csv",
      fileName: "orders.csv",
      workbookSheets: ["Sheet1"],
      selectedSheet: "Sheet1",
      headers: HEADERS,
      rows: all,
      totalRows: 3,
      all,
    });
    (createUiClient as jest.Mock).mockReturnValue({
      readRegistry: jest.fn().mockResolvedValue({ resources: [] }),
      listResource,
      resourceImports: { prepare, start, getRun, cancel },
    });
  });

  test("aborts a pending preparation when the upload unmounts", async () => {
    prepare.mockImplementation(() => new Promise(() => {}));
    const view = await renderPortal(<ShipmentUpload />, {
      scopeType: "sender",
    });
    pick();
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    const signal = (prepare.mock.calls[0][1] as { signal: AbortSignal }).signal;
    expect(signal.aborted).toBe(false);
    view.unmount();
    expect(signal.aborted).toBe(true);
  });

  test("aborts a pending run read when the import screen unmounts", async () => {
    window.history.replaceState(null, "", `/portal/imports/new?run=${RUN_1}`);
    getRun.mockImplementation(() => new Promise(() => {}));
    const view = await renderPortal(<ShipmentUpload />, {
      scopeType: "sender",
    });
    await waitFor(() => expect(getRun).toHaveBeenCalledTimes(1));
    const signal = (getRun.mock.calls[0][1] as { signal: AbortSignal }).signal;
    expect(signal.aborted).toBe(false);
    view.unmount();
    expect(signal.aborted).toBe(true);
  });

  test("a correction is checked again and only then can everything be created", async () => {
    prepare
      .mockResolvedValueOnce(oneBad)
      .mockResolvedValueOnce(clean(RUN_2, 3));
    start.mockResolvedValue({
      run: { id: RUN_2, status: "queued", total_rows: 3 },
    });
    await renderPortal(<ShipmentUpload />, {
      scopeType: "sender",
      capabilities: ["shipments.create"],
    });
    pick();

    expect(
      await screen.findByText("2 of 3 rows are ready", { selector: "h2" }),
    ).toBeInTheDocument();
    expect(form(0).get("resource_key")).toBe("shipments");
    expect(json(0, "scope_context")).toEqual({});
    fireEvent.click(screen.getByTestId(`${ID}-fix-2`));
    const input = screen.getByLabelText("Cash to collect");
    // Saving the same wrong value again is refused on the page.
    fireEvent.submit(input.closest("form")!);
    expect(prepare).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: "25" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    expect(json(1, "row_overrides")).toEqual({ "2": { cod_amount: "25" } });
    const create = await screen.findByRole("button", {
      name: "Create 3 shipments",
    });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        { run_id: RUN_2 },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect(
      await screen.findByText("Creating your shipments", { selector: "h2" }),
    ).toBeInTheDocument();
    expect(window.location.search).toBe(`?run=${RUN_2}`);
  });

  test("rows that stay wrong are taken out and that smaller file is checked before it starts", async () => {
    prepare
      .mockResolvedValueOnce(oneBad)
      .mockResolvedValueOnce(clean(RUN_2, 2));
    start.mockResolvedValue({
      run: { id: RUN_2, status: "queued", total_rows: 2 },
    });
    await renderPortal(<ShipmentUpload />, { scopeType: "sender" });
    pick();
    fireEvent.click(
      await screen.findByRole("button", { name: "Create 2 shipments" }),
    );

    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        { run_id: RUN_2 },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect((form(1).get("file") as File).size).toBeGreaterThan(0);
    expect(await screen.findByText("1 row was left out")).toBeInTheDocument();
  });

  test("nothing starts when the smaller file is refused", async () => {
    prepare.mockResolvedValueOnce(oneBad).mockResolvedValueOnce({
      ok: true,
      dry_run: { ...oneBad.dry_run, run_id: RUN_2, total_rows: 2 },
    });
    await renderPortal(<ShipmentUpload />, { scopeType: "sender" });
    pick();
    fireEvent.click(
      await screen.findByRole("button", { name: "Create 2 shipments" }),
    );
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    await screen.findByText(/of 2 rows are ready/, { selector: "h2" });
    expect(start).not.toHaveBeenCalled();
  });

  test("a client admin chooses the sender first and it goes with the file", async () => {
    listResource.mockResolvedValue({
      items: [
        { id: "s-1", name: "Store one" },
        { id: "s-2", name: "Store two" },
      ],
    });
    prepare.mockResolvedValue(clean(RUN_1, 3));
    await renderPortal(<ShipmentUpload />, { scopeType: "client" });
    await screen.findByRole("option", { name: "Store two" });
    expect(screen.getByTestId(`${ID}-file-input`)).toBeDisabled();
    fireEvent.change(screen.getByTestId(`${ID}-scope-sender`), {
      target: { value: "s-2" },
    });
    pick();
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    expect(json(0, "scope_context")).toEqual({ sender: "s-2" });
  });

  test("a reload comes back to the result, in Arabic, with the rows that failed", async () => {
    window.history.replaceState(null, "", `/portal/imports/new?run=${RUN_1}`);
    getRun.mockResolvedValue({
      id: RUN_1,
      status: "completed_with_errors",
      total_rows: 3,
      created_count: 2,
      failed_count: 1,
      source_file_name: "orders.csv",
      rows: [
        { row_number: 1, execution_status: "succeeded" },
        {
          row_number: 2,
          execution_status: "failed",
          reason_codes: ["execution_failed"],
          reason_messages: ["client_reference_in_use"],
        },
        { row_number: 3, execution_status: "succeeded" },
      ],
    });
    await renderPortal(<ShipmentUpload />, {
      scopeType: "sender",
      locale: "ar",
    });
    const panel = await screen.findByTestId(`${ID}-run`);
    expect(
      within(panel).getByText("أُنشئت شحنتان", { selector: "h2" }),
    ).toBeInTheDocument();
    expect(
      within(panel).getByText("هذا المرجع مستخدم في شحنة أخرى"),
    ).toBeInTheDocument();
    expect(
      within(panel).getByRole("button", { name: "تنزيل هذه الصفوف" }),
    ).toBeInTheDocument();
  });

  test("stopping needs a reason", async () => {
    window.history.replaceState(null, "", `/portal/imports/new?run=${RUN_1}`);
    getRun.mockResolvedValue({ id: RUN_1, status: "queued", total_rows: 3 });
    cancel.mockResolvedValue({
      run: { id: RUN_1, status: "canceled", total_rows: 3 },
    });
    await renderPortal(<ShipmentUpload />, { scopeType: "sender" });
    fireEvent.click(await screen.findByTestId(`${ID}-cancel-import`));
    const dialog = await screen.findByRole("dialog");
    const reason = within(dialog).getByLabelText("Reason");
    fireEvent.submit(reason.closest("form")!);
    expect(cancel).not.toHaveBeenCalled();
    fireEvent.change(reason, { target: { value: "wrong file" } });
    fireEvent.submit(reason.closest("form")!);
    await waitFor(() =>
      expect(cancel).toHaveBeenCalledWith(
        {
          runId: RUN_1,
          reason: "wrong file",
        },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect(
      await screen.findByText("The upload was stopped", { selector: "h2" }),
    ).toBeInTheDocument();
  });
});
