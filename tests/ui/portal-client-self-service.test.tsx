jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: jest.fn(),
    push: jest.fn(),
    refresh: jest.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

import { randomUUID } from "node:crypto";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiClient } from "@masarx/api";
import { moneyViews } from "../../apps/portal/app/money/_parts/access";
import { CashList } from "../../apps/portal/app/money/_parts/cash-list";
import { InvoiceList } from "../../apps/portal/app/money/_parts/invoice-list";
import { InvoicePage } from "../../apps/portal/app/money/_parts/invoice-page";
import { PayoutPage } from "../../apps/portal/app/money/_parts/payout-page";
import { MovePickup } from "../../apps/portal/app/operations/pickups/_parts/move-pickup";
import { NewPickup } from "../../apps/portal/app/operations/pickups/_parts/new-pickup";
import { ShipmentChange } from "../../apps/portal/app/resources/shipments/change/_parts/shipment-change";
import { renderPortal } from "./portal-test-utils";

if (!globalThis.crypto.randomUUID)
  Object.defineProperty(globalThis.crypto, "randomUUID", { value: randomUUID });
const mockedClient = createUiClient as unknown as jest.Mock;
const SHIPMENT = "33333333-3333-4333-8333-333333333333";
const RECORD = "44444444-4444-4444-8444-444444444444";
const MONEY = ["client_statements.read", "client_invoices.read"];

describe("a client's own money", () => {
  it("opens only for a client or a sender, one tab per permission", () => {
    const can = (key: string) => MONEY.includes(key);
    expect(moneyViews("client", can)).toEqual(["cash", "payouts", "invoices"]);
    expect(
      moneyViews("sender", (key) => key === "client_invoices.read"),
    ).toEqual(["invoices"]);
    expect(moneyViews("client", () => false)).toEqual([]);
    expect(moneyViews("tenant", () => true)).toEqual([]);
    expect(moneyViews(null, () => true)).toEqual([]);
  });

  it("asks the server for nothing without the permission", async () => {
    const rpc = jest.fn();
    mockedClient.mockReturnValue({ rpc });
    await renderPortal(<CashList />, {
      scopeType: "client",
      capabilities: ["cod.read"],
    });
    expect(screen.getByTestId("portal-money-denied")).toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();
  });

  it("lists cash after corrections, with the server's totals, and leaves an amount nobody collected empty", async () => {
    const rpc = jest.fn().mockResolvedValue({
      ok: true,
      total: 2,
      summary: [
        {
          currency: "SAR",
          awaiting: 50,
          collected: 90,
          paid_out: 0,
          not_paid_out: 90,
        },
      ],
      items: [
        {
          shipment_id: SHIPMENT,
          tracking_number: "TRK-1",
          currency: "SAR",
          expected: 100,
          collected: 90,
          adjustment: -10,
          difference: -10,
          state: "difference",
          method: "cash",
        },
        {
          shipment_id: RECORD,
          tracking_number: "TRK-2",
          currency: "SAR",
          expected: 50,
          collected: null,
          adjustment: 0,
          difference: null,
          state: "awaiting",
        },
      ],
    });
    mockedClient.mockReturnValue({ rpc });
    await renderPortal(<CashList />, {
      scopeType: "client",
      capabilities: MONEY,
    });
    const table = await screen.findByRole("table");
    const first = (await within(table).findByText("TRK-1")).closest("tr")!;
    expect(first).toHaveTextContent("Does not match");
    expect(first).toHaveTextContent(/SAR\s90/);
    const second = within(table).getByText("TRK-2").closest("tr")!;
    expect(second).toHaveTextContent("To collect");
    expect(second).not.toHaveTextContent(/SAR\s0/);
    expect(screen.getByTestId("portal-money-totals")).toHaveTextContent(
      /Not paid to you yetSAR\s90/,
    );
    expect(rpc).toHaveBeenCalledWith("client_cash_list_v1", {
      p_input: { limit: 200, offset: 0 },
    });
  });

  it("says when the list did not load and tries again", async () => {
    const rpc = jest
      .fn()
      .mockResolvedValue({ ok: false, error: { code: "denied" } });
    mockedClient.mockReturnValue({ rpc });
    await renderPortal(<InvoiceList />, {
      scopeType: "sender",
      capabilities: MONEY,
    });
    const again = await screen.findByRole(
      "button",
      { name: /try again/i },
      { timeout: 15_000 },
    );
    rpc.mockResolvedValue({ ok: true, total: 0, summary: [], items: [] });
    await userEvent.setup().click(again);
    expect(await screen.findByText("No invoices yet.")).toBeInTheDocument();
  }, 20_000);

  it("shows one invoice in Arabic with its sums, and prints it", async () => {
    const rpc = jest.fn().mockResolvedValue({
      ok: true,
      invoice: {
        invoice_number: "INV-7",
        state: "overdue",
        currency: "SAR",
        subtotal: 100,
        tax_total: 15,
        total: 115,
        amount_paid: 15,
        amount_due: 100,
        issuer_name: "Example Carrier",
        client_name: "Example Client",
        seller_tax_number: "300000000000003",
        buyer_tax_number: null,
        due_at: "2026-12-01",
        lines: [
          {
            description: null,
            line_type: "cod_fee",
            quantity: 2,
            unit_price: 50,
            amount: 100,
            currency: "SAR",
          },
        ],
      },
    });
    mockedClient.mockReturnValue({ rpc });
    const print = jest
      .spyOn(window, "print")
      .mockImplementation(() => undefined);
    await renderPortal(<InvoicePage id={RECORD} />, {
      scopeType: "client",
      capabilities: MONEY,
      locale: "ar",
    });
    expect(await screen.findByText(/INV-7/)).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith("client_invoice_get_v1", {
      p_invoice_id: RECORD,
    });
    expect(document.body.textContent).not.toMatch(/cod_fee|overdue|MISSING/);
    expect(screen.getByText("300000000000003")).toBeInTheDocument();
    expect(screen.getByText("الضريبة")).toBeInTheDocument();
    // A number nobody recorded has no line, not an empty one.
    expect(screen.queryByText("الرقم الضريبي للمشتري")).toBeNull();
    await userEvent.setup().click(screen.getByTestId("portal-money-print"));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it("says nothing about tax when none is recorded", async () => {
    mockedClient.mockReturnValue({
      rpc: jest.fn().mockResolvedValue({
        ok: true,
        invoice: {
          invoice_number: "INV-8",
          state: "due",
          currency: "SAR",
          subtotal: 0,
          tax_total: 0,
          total: 115,
          amount_paid: 0,
          amount_due: 115,
          lines: [],
        },
      }),
    });
    await renderPortal(<InvoicePage id={RECORD} />, {
      scopeType: "client",
      capabilities: MONEY,
    });
    expect(await screen.findByText("Total")).toBeInTheDocument();
    expect(screen.queryByText("Tax")).toBeNull();
    expect(screen.queryByText("Subtotal")).toBeNull();
    expect(screen.queryByText(/VAT number/)).toBeNull();
  });

  it("does not show a payout statement of someone else, and never writes a missing amount as zero", async () => {
    const rpc = jest.fn().mockResolvedValueOnce({
      ok: false,
      error: { code: "statement_not_found" },
    });
    mockedClient.mockReturnValue({ rpc });
    const { unmount } = await renderPortal(<PayoutPage id={RECORD} />, {
      scopeType: "sender",
      capabilities: MONEY,
    });
    expect(
      await screen.findByText("This is not here, or you cannot see it."),
    ).toBeInTheDocument();
    unmount();
    rpc.mockResolvedValue({
      ok: true,
      statement: {
        id: RECORD,
        status: "posted",
        created_at: "2026-12-20T09:00:00Z",
        amounts: [
          {
            currency: "SAR",
            collected: 90,
            fees: null,
            adjustments: null,
            refunds: 7,
            paid: null,
          },
        ],
        paid_out: false,
        line_total: 0,
        lines: [],
      },
    });
    await renderPortal(<PayoutPage id={RECORD} />, {
      scopeType: "client",
      capabilities: MONEY,
    });
    const fees = (await screen.findByText("Fees")).parentElement!;
    expect(fees).toHaveTextContent("Not recorded");
    expect(screen.getByText("Refunds").parentElement).toHaveTextContent(
      /SAR\s7/,
    );
    // Posted without a payout: closed, never "Paid".
    expect(screen.getByText("Closed")).toBeInTheDocument();
    expect(
      screen.getByText("No amounts are recorded on this statement."),
    ).toBeInTheDocument();
  });
});

describe("asking to cancel or return", () => {
  const status = {
    ok: true,
    shipment_id: SHIPMENT,
    requests: [
      {
        support_case_id: "c1",
        request_type: "return",
        requested_by: "sender",
        state: "rejected",
        requested_value: { reason: "Wrong item" },
        created_at: "2026-12-20T09:00:00Z",
      },
    ],
    request_types: [
      {
        request_type: "reschedule_date",
        allowed: false,
        reason: "shipment_status_not_allowed",
      },
      {
        request_type: "location_change",
        allowed: false,
        reason: "request_type_disabled",
      },
      { request_type: "cancel", allowed: true },
      {
        request_type: "return",
        allowed: false,
        reason: "shipment_delete_window_expired",
      },
    ],
  };
  const server = (submit = jest.fn(), answer: unknown = status) => {
    mockedClient.mockReturnValue({
      shipmentChangeRequestStatus: jest.fn().mockResolvedValue(answer),
      getResource: jest.fn().mockResolvedValue({
        id: SHIPMENT,
        tracking_number: "TRK-1",
        status: "pending",
      }),
      submitShipmentChangeRequest: submit,
    });
    return submit;
  };

  it("is never chosen for the person, needs a reason, and says why the server refused", async () => {
    const submit = server(
      jest
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          error: { code: "operation_not_allowed" },
        })
        .mockResolvedValue({ ok: true, submitted: true }),
    );
    await renderPortal(<ShipmentChange shipmentId={SHIPMENT} canAsk />, {
      scopeType: "client",
      capabilities: ["customer_shipment_changes.request"],
    });
    const user = userEvent.setup();
    const cancel = await screen.findByRole("radio", {
      name: /Cancel shipment/,
    });
    expect(cancel).not.toBeChecked();
    expect(screen.queryByTestId("portal-shipment-change-submit")).toBeNull();
    await user.click(cancel);
    await user.click(screen.getByTestId("portal-shipment-change-submit"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Write why you ask for this.",
    );
    expect(submit).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("Reason"), "Order cancelled");
    await user.click(screen.getByTestId("portal-shipment-change-submit"));
    expect(
      await screen.findByTestId("portal-shipment-change-error"),
    ).toHaveTextContent("moved on");
    await user.click(screen.getByTestId("portal-shipment-change-submit"));
    expect(
      await screen.findByTestId("portal-shipment-change-sent"),
    ).toBeInTheDocument();
    expect(submit).toHaveBeenLastCalledWith({
      shipment_id: SHIPMENT,
      request_type: "cancel",
      payload: { reason: "Order cancelled" },
      client_request_id: submit.mock.calls[0][0].client_request_id,
    });
    const earlier = screen.getByTestId("portal-shipment-change-requests");
    expect(earlier).toHaveTextContent("Wrong item");
    expect(earlier).toHaveTextContent("The sender asked on");
  });

  it("reads in Arabic, and stays out while the server does not offer it", async () => {
    server();
    const { unmount } = await renderPortal(
      <ShipmentChange shipmentId={SHIPMENT} canAsk />,
      { scopeType: "client", locale: "ar" },
    );
    expect(
      await screen.findByRole("radio", { name: /إلغاء الشحنة/ }),
    ).toBeEnabled();
    unmount();
    server(jest.fn(), {
      ...status,
      request_types: status.request_types.slice(0, 2),
    });
    await renderPortal(<ShipmentChange shipmentId={SHIPMENT} canAsk />, {
      scopeType: "client",
    });
    await screen.findByTestId("portal-shipment-change-form");
    expect(screen.queryByRole("radio", { name: /Cancel shipment/ })).toBeNull();
  });
});

describe("a client's own pickups", () => {
  it("asks through the client function, without the fields only staff may set", async () => {
    const rpc = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: "notice_too_short" } })
      .mockResolvedValue({ ok: true, created: true, tracking_number: "TRK-5" });
    mockedClient.mockReturnValue({
      rpc,
      listResource: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    });
    const onDone = jest.fn().mockResolvedValue(undefined);
    await renderPortal(<NewPickup onClose={jest.fn()} onDone={onDone} />, {
      scopeType: "sender",
      scopeId: RECORD,
      capabilities: ["pickups.request"],
    });
    expect(screen.queryByLabelText(/^Branch/)).toBeNull();
    expect(screen.queryByLabelText(/^Client$/)).toBeNull();
    const set = (id: string, value: string) =>
      fireEvent.change(document.getElementById(id)!, { target: { value } });
    set("pickup-line1", "Example Street");
    set("pickup-city", "Riyadh");
    set("pickup-start", "2026-12-28T12:00");
    set("pickup-end", "2026-12-28T14:00");
    const user = userEvent.setup();
    await user.click(
      screen.getByTestId("portal-pickup-requests-create-submit"),
    );
    expect(
      await screen.findByText("This is too soon. Choose a later time."),
    ).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    await user.click(
      screen.getByTestId("portal-pickup-requests-create-submit"),
    );
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const [name, { p_input: input }] = rpc.mock.calls[1];
    expect(name).toBe("portal_pickup_request_v1");
    expect(input).toMatchObject({
      window_start_at: "2026-12-28T09:00:00.000Z",
      window_end_at: "2026-12-28T11:00:00.000Z",
      sender_id: RECORD,
      box_count: 1,
      origin_address: { line1: "Example Street", city: "Riyadh" },
      idempotency_key: rpc.mock.calls[0][1].p_input.idempotency_key,
    });
    expect(Object.keys(input)).not.toEqual(
      expect.arrayContaining(["organization_id"]),
    );
    expect(Object.keys(input)).not.toEqual(
      expect.arrayContaining(["client_id"]),
    );
  });

  it("moves its own pickup and says when the company does not allow it", async () => {
    const rpc = jest.fn().mockResolvedValue({
      ok: false,
      error: { code: "pickup_reschedule_disabled" },
    });
    mockedClient.mockReturnValue({ rpc });
    await renderPortal(
      <MovePickup
        row={{
          shipment_id: SHIPMENT,
          requested_window_start_at: "2026-12-28T09:00:00Z",
          requested_window_end_at: "2026-12-28T11:00:00Z",
        }}
        title="TRK-1"
        onClose={jest.fn()}
        onDone={jest.fn()}
      />,
      { scopeType: "client", capabilities: ["pickups.request"], locale: "ar" },
    );
    const user = userEvent.setup();
    await user.type(document.getElementById("move-reason")!, "Closed");
    await user.click(screen.getByTestId("portal-pickup-move-submit"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/شركة التوصيل/);
    expect(rpc).toHaveBeenCalledWith(
      "portal_pickup_reschedule_v1",
      expect.anything(),
    );
  });
});
