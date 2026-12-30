jest.mock("@masarx/api", () => ({ ...jest.requireActual("@masarx/api"), createUiClient: jest.fn() }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

import { randomUUID } from "node:crypto";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiClient } from "@masarx/api";
import { loadMessages } from "../../apps/portal/i18n";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { TimeZoneProvider } from "../../apps/portal/app/_kit/format";
import { ChangeForm } from "../../apps/portal/app/operations/shipment-amend-cancel/_parts/change-form";
import type { ChangeState } from "../../apps/portal/app/operations/shipment-amend-cancel/_parts/operations";
import { ChangeReview } from "../../apps/portal/app/operations/customer-shipment-changes/_parts/change-review";
import { readChange } from "../../apps/portal/app/operations/customer-shipment-changes/_parts/change-request";
import { ShipmentChange } from "../../apps/portal/app/resources/shipments/change/_parts/shipment-change";
import { Support } from "../../apps/portal/app/help/_parts/support";
import { TrackShipments } from "../../apps/portal/app/tracking/_parts/track-shipments";
import { renderWithIntl } from "./test-utils";

const mockedClient = createUiClient as unknown as jest.Mock;
// Browsers have this on every secure page; jsdom does not.
if (!globalThis.crypto.randomUUID) Object.defineProperty(globalThis.crypto, "randomUUID", { value: randomUUID });
const SHIPMENT = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";

async function show(node: React.ReactElement, { capabilities = ["*"], scopeType = null as string | null, locale = "en" as "en" | "ar" } = {}) {
  const messages = (await loadMessages(locale)) as Record<string, unknown>;
  return renderWithIntl(
    <PortalContextProvider value={{ basePath: "", userId: "user-1", timeZone: "Asia/Riyadh", organization: null, scopeType, scopeId: null, capabilities }}>
      <TimeZoneProvider value="Asia/Riyadh">{node}</TimeZoneProvider>
    </PortalContextProvider>,
    { locale, messages }
  );
}

describe("asking for a change", () => {
  const allowed = {
    ok: true,
    shipment_id: SHIPMENT,
    requests: [],
    request_types: [
      { request_type: "reschedule_date", allowed: true, available_dates: ["2026-12-26", "2026-12-27"] },
      { request_type: "location_change", allowed: true },
    ],
  };
  const client = (status: unknown, submit = jest.fn()) => {
    mockedClient.mockReturnValue({
      shipmentChangeRequestStatus: jest.fn().mockResolvedValue(status),
      getResource: jest.fn().mockResolvedValue({ id: SHIPMENT, tracking_number: "TRK-1", status: "pending", promised_delivery_date: "2026-12-26" }),
      submitShipmentChangeRequest: submit,
    });
    return submit;
  };

  it("sends the same request again under the same id, and a changed one under a new id", async () => {
    const submit = client(allowed, jest.fn().mockRejectedValue(new Error("network")));
    await show(<ShipmentChange shipmentId={SHIPMENT} canAsk />, { scopeType: "sender" });
    const user = userEvent.setup();
    const send = await screen.findByTestId("portal-shipment-change-submit");
    await user.click(send);
    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Choose a day.");

    await user.click(screen.getByRole("radio", { name: /Dec 27/ }));
    expect(screen.getByRole("radio", { name: /Dec 26/ })).toBeDisabled();
    await user.click(send);
    await screen.findByTestId("portal-shipment-change-error");
    await user.click(send);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    await screen.findByTestId("portal-shipment-change-error");
    await user.type(screen.getByLabelText(/^Note/), "Evening");
    await user.click(send);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));

    const [first, second, third] = submit.mock.calls.map(([input]) => input);
    expect(first).toMatchObject({ shipment_id: SHIPMENT, request_type: "reschedule_date", payload: { requested_date: "2026-12-27" } });
    expect(second.client_request_id).toBe(first.client_request_id);
    expect(third.client_request_id).not.toBe(first.client_request_id);
  });

  it("says why nothing can be asked and still shows earlier requests", async () => {
    client({
      ...allowed,
      requests: [{ support_case_id: "c1", request_type: "location_change", state: "rejected", requested_by: "sender", created_at: "2026-12-20T09:00:00Z", decision_reason: "Outside our area" }],
      request_types: [
        { request_type: "reschedule_date", allowed: false, reason: "shipment_status_not_allowed" },
        { request_type: "location_change", allowed: false, pending_support_case_id: "c2" },
      ],
    });
    await show(<ShipmentChange shipmentId={SHIPMENT} canAsk />, { scopeType: "sender" });
    expect(await screen.findByTestId("portal-shipment-change-requests")).toHaveTextContent("Outside our area");
    for (const radio of screen.getAllByRole("radio")) expect(radio).toBeDisabled();
    expect(screen.queryByTestId("portal-shipment-change-submit")).not.toBeInTheDocument();
  });

  const kinds = ["reschedule_date", "location_change", "cancel", "return"];

  it.each([
    ["en", "Cancel shipment The delivery route is final.", "Return shipment The delivery route is final."],
    ["ar", "إلغاء الشحنة اعتُمد مسار التوصيل.", "إرجاع الشحنة اعتُمد مسار التوصيل."],
  ] as const)("says that a final route closes the changes (%s)", async (locale, cancel, returned) => {
    client({
      ...allowed,
      request_types: kinds.map((request_type) => ({ request_type, allowed: false, reason: request_type === "return" ? "shipment_status_not_allowed" : "shipment_route_frozen" })),
    });
    const view = await show(<ShipmentChange shipmentId={SHIPMENT} canAsk />, { scopeType: "sender", locale });
    expect(await screen.findByRole("radio", { name: cancel })).toBeDisabled();
    expect(screen.queryByRole("radio", { name: returned })).not.toBeInTheDocument();
    expect(screen.queryByTestId("portal-shipment-change-submit")).not.toBeInTheDocument();
    expect(view.container).not.toHaveTextContent("shipment_route_frozen");
  });

  it.each([
    ["en", "Cancel shipment", "Reason", "The delivery route is final."],
    ["ar", "إلغاء الشحنة", "السبب", "اعتُمد مسار التوصيل."],
  ] as const)("tells a sender whose route became final after the form was opened (%s)", async (locale, cancel, reason, refusal) => {
    const submit = client(
      { ...allowed, request_types: [...allowed.request_types, { request_type: "cancel", allowed: true }] },
      jest.fn().mockResolvedValue({ ok: false, error: { code: "operation_not_allowed", reason: "shipment_route_frozen" } }),
    );
    await show(<ShipmentChange shipmentId={SHIPMENT} canAsk />, { scopeType: "sender", locale });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("radio", { name: cancel }));
    await user.type(screen.getByLabelText(reason), "Ordered twice");
    await user.click(screen.getByTestId("portal-shipment-change-submit"));
    expect(await screen.findByTestId("portal-shipment-change-error")).toHaveTextContent(refusal);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ shipment_id: SHIPMENT, request_type: "cancel", payload: { reason: "Ordered twice" } }));
    expect(screen.queryByTestId("portal-shipment-change-sent")).not.toBeInTheDocument();
  });
});

describe("deciding a change", () => {
  const change = readChange({
    id: "case-1",
    status: "open",
    resource_id: SHIPMENT,
    changed_fields: ["promised_delivery_date"],
    metadata: {
      request_type: "reschedule_date",
      tracking_number: "TRK-1",
      before_snapshot: { promised_delivery_date: "2026-12-26" },
      requested_snapshot: { promised_delivery_date: "2026-12-27" },
    },
  });

  it("asks before it applies, and reports only a confirmed result as done", async () => {
    const rpc = jest.fn().mockResolvedValue({ ok: true, support_case_id: "another", outcome: "applied", current_snapshot: { status: "pending" } });
    mockedClient.mockReturnValue({ rpc });
    await show(<ChangeReview change={change} testIdPrefix="x" />);
    const user = userEvent.setup();
    await user.type(screen.getByTestId("x-review-reason"), "Fine");
    await user.click(screen.getByTestId("x-review-approve"));
    expect(rpc).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId("x-review-confirm-submit"));
    expect(await screen.findByTestId("x-review-error")).toBeInTheDocument();
    expect(screen.queryByTestId("x-review-success")).not.toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith("public_tracking_review_request_v1", { p_input: { support_case_id: "case-1", decision: "approved", reason: "Fine" } });

    rpc.mockResolvedValue({ ok: true, support_case_id: "case-1", outcome: "applied", current_snapshot: { status: "pending" } });
    await user.click(screen.getByTestId("x-review-approve"));
    await user.click(await screen.findByTestId("x-review-confirm-submit"));
    expect(await screen.findByTestId("x-review-success")).toHaveTextContent("TRK-1");
    expect(screen.queryByTestId("x-review-approve")).not.toBeInTheDocument();
  });

  it("offers no decision without the review permission", async () => {
    await show(<ChangeReview change={change} testIdPrefix="x" />, { capabilities: ["shipments.read"] });
    expect(screen.queryByTestId("x-review-approve")).not.toBeInTheDocument();
    expect(screen.getByTestId("x-review-blocked")).toBeInTheDocument();
  });
});

describe("changing a shipment as staff", () => {
  const options = {
    operations: {
      modify: { allowed: true },
      reschedule: { allowed: true },
      address: { allowed: true },
      cancel: { allowed: true },
      return: { allowed: false, reason: "shipment_status_not_allowed", allowed_statuses: ["delivery_failed"] },
    },
  } as unknown as React.ComponentProps<typeof ChangeForm>["options"];

  it("cancels only after the person confirms", async () => {
    const action = jest.fn<Promise<ChangeState>, [ChangeState, FormData]>().mockResolvedValue({ status: "success", operation: "cancel", code: "done.cancel" });
    await show(<ChangeForm action={action} shipmentId={SHIPMENT} options={options} current={{ tracking_number: "TRK-1" }} testId="x" />);
    const user = userEvent.setup();
    await user.click(screen.getByTestId("x-choose-cancel"));
    await user.type(screen.getByTestId("x-cancel-reason"), "Duplicate");
    await user.click(screen.getByTestId("x-cancel-submit"));
    expect(action).not.toHaveBeenCalled();
    await user.click(await screen.findByTestId("x-confirm-submit"));
    expect(await screen.findByTestId("x-success")).toHaveTextContent("Shipment cancelled.");
    const data = action.mock.calls[0]![1];
    expect(Object.fromEntries(data)).toMatchObject({ shipment_id: SHIPMENT, operation: "cancel", reason: "Duplicate" });
  });

  it("explains a closed change and keeps its button off", async () => {
    await show(<ChangeForm action={jest.fn()} shipmentId={SHIPMENT} options={options} current={{}} testId="x" />);
    await userEvent.setup().click(screen.getByTestId("x-choose-return"));
    expect(screen.getByRole("status")).toHaveTextContent("Possible only while the shipment is:");
    expect(screen.getByTestId("x-return-submit")).toBeDisabled();
  });

  it.each([
    ["en", "The delivery route is final. You can no longer change or cancel this shipment."],
    ["ar", "اعتُمد مسار التوصيل. لم يعد بإمكانك تعديل هذه الشحنة أو إلغاؤها."],
  ] as const)("explains a frozen route in %s without leaking the server code", async (locale, expected) => {
    const frozen = {
      operations: {
        modify: { allowed: false, reason: "shipment_route_frozen" },
        reschedule: { allowed: false, reason: "shipment_route_frozen" },
        address: { allowed: false, reason: "shipment_route_frozen" },
        cancel: { allowed: false, reason: "shipment_route_frozen" },
      },
    } as unknown as React.ComponentProps<typeof ChangeForm>["options"];
    const view = await show(<ChangeForm action={jest.fn()} shipmentId={SHIPMENT} options={frozen} current={{}} testId="x" />, { locale });
    expect(screen.getByRole("status")).toHaveTextContent(expected);
    expect(screen.getByTestId("x-modify-submit")).toBeDisabled();
    expect(view.container.textContent).not.toContain("shipment_route_frozen");
  });
});

describe("tracking", () => {
  const lookup = { resource: "shipments", filterKey: "identifier" };

  it("shows each shipment found and names the numbers that were not", async () => {
    const listResource = jest.fn(async (resource: string, filters: Record<string, unknown>) => {
      // Auxiliary alias resources and the per-input C3 fallback are empty. This keeps
      // the fixture explicit about the resolver's per-input result contract.
      if (resource !== "shipments" || !JSON.stringify(filters).includes("A1")) return { items: [], total: 0 };
      return {
        items: [{ id: "s2", tracking_number: "B2", status: "delivered" }, { id: "s1", tracking_number: "A1", status: "pending" }],
        total: 2,
      };
    });
    mockedClient.mockReturnValue({ listResource, getShipmentTimeline: jest.fn().mockResolvedValue({ timeline_events: [] }) });
    await show(<TrackShipments lookup={lookup} initial="" signedIn handoff={null} />);
    const user = userEvent.setup();
    await user.type(screen.getByTestId("portal-tracking-input"), "A1 B2 C3");
    await user.click(screen.getByTestId("portal-tracking-submit"));
    expect(await screen.findByTestId("portal-tracking-missing")).toHaveTextContent("C3");
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual(["A1", "B2"]);
    expect(listResource).toHaveBeenCalledTimes(3);
  });

  it("reads nothing for a signed-out visitor", async () => {
    mockedClient.mockClear();
    await show(<TrackShipments lookup={lookup} initial="A1" signedIn={false} handoff={null} />, { capabilities: [] });
    expect(screen.getByTestId("portal-tracking-signin")).toBeInTheDocument();
    expect(mockedClient).not.toHaveBeenCalled();
  });
});

it("writes support in Arabic and links only to screens the person can use", async () => {
  await show(<Support signedIn />, { locale: "ar", scopeType: "sender", capabilities: ["labels.read"] });
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/[؀-ۿ]/);
  const links = [...document.querySelectorAll("a")].map((link) => link.getAttribute("href"));
  expect(links).toContain("/labels");
  expect(links).not.toContain("/resources/shipments/new");
});

describe("support contacts", () => {
  const contacts = (rpc: jest.Mock) => mockedClient.mockReturnValue({ rpc });

  it("links only the contacts that are set and usable", async () => {
    contacts(jest.fn().mockResolvedValue({ whatsapp: "+966 50 000 0001", phone: "920000001", email: "javascript:alert(1)" }));
    await show(<Support signedIn />, { locale: "ar", scopeType: "sender", capabilities: [] });
    const card = await screen.findByTestId("portal-help-contacts");
    const links = [...card.querySelectorAll("a")];
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["https://wa.me/966500000001", "tel:920000001"]);
    expect(links[0]).toHaveTextContent("واتساب");
    expect(links[0]!.querySelector("bdi")).toHaveAttribute("dir", "ltr");
    expect(screen.queryByText("تعديل وسائل التواصل")).not.toBeInTheDocument();
  });

  it.each([
    ["none is set", jest.fn().mockResolvedValue({})],
    ["they cannot be read", jest.fn().mockRejectedValue(new Error("offline"))],
  ])("shows nothing when %s", async (_case, rpc) => {
    contacts(rpc);
    await show(<Support signedIn />, { capabilities: ["system.write"] });
    await waitFor(() => expect(rpc).toHaveBeenCalledWith("ui_support_contacts_v1"));
    expect(screen.queryByTestId("portal-help-contacts")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Edit contacts" })).toHaveAttribute("href", "/settings/request?category=support_policy");
  });

  it("asks for nothing before sign-in", async () => {
    mockedClient.mockClear();
    await show(<Support signedIn={false} />, { capabilities: [] });
    expect(mockedClient).not.toHaveBeenCalled();
  });
});
