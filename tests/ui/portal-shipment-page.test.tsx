import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { createUiClient } from "@masarx/api";
import kit from "../../apps/portal/messages/areas/en/kit.json";
import shipmentWords from "../../apps/portal/messages/areas/en/shipment.json";
import messages from "../../packages/config/messages/en.json";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { HistoryCard } from "../../apps/portal/app/resources/shipments/_parts/shipment-cards";
import { ShipmentDetail } from "../../apps/portal/app/resources/shipments/_parts/shipment-detail";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams("id=ship-2&view=trouble"),
}));
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

type Props = Parameters<typeof ShipmentDetail>[0];

const core: Props["core"] = {
  state: "ready",
  partial: false,
  shipment: {
    id: "ship-2",
    status: "delivery_failed",
    tracking_number: "TRK-2",
    recipient_id: "11111111-1111-4111-8111-111111111111",
    cod_amount: 0,
    cod_currency: "SAR",
  },
  names: { recipient: "Reem", sender: "Najd Store", client: "" },
  recipient: null,
  to: null,
  from: null,
  changes: null,
  staffChanges: [],
  trackingBase: null,
  fieldLabels: {},
};

function show(node: React.ReactNode, capabilities: string[] = []) {
  return render(
    <NextIntlClientProvider
      locale="en"
      timeZone="UTC"
      messages={
        { ...messages, portal: { kit, shipment: shipmentWords } } as never
      }
    >
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <PortalContextProvider
          value={{
            basePath: "/portal",
            userId: "user-1",
            timeZone: "Asia/Riyadh",
            organization: null,
            scopeType: "sender",
            scopeId: null,
            capabilities,
          }}
        >
          {node}
        </PortalContextProvider>
      </QueryClientProvider>
    </NextIntlClientProvider>,
  );
}

const detail = (patch: Partial<Props["core"]> = {}) => (
  <ShipmentDetail
    id="ship-2"
    core={{ ...core, ...patch }}
    latest={null}
    label={null}
    history={null}
    proof={null}
    contents={null}
  />
);

beforeEach(() => {
  jest.mocked(createUiClient).mockReturnValue({
    listResource: jest.fn().mockResolvedValue({
      items: [{ id: "ship-1" }, { id: "ship-2" }, { id: "ship-3" }],
      total: 3,
    }),
  } as never);
});

it("keeps the list's view in back, previous and next, and record IDs in the closed technical part", async () => {
  show(detail());
  expect(screen.getByRole("link", { name: "Shipments" })).toHaveAttribute(
    "href",
    "/portal/resources/shipments?view=trouble",
  );
  await waitFor(() =>
    expect(screen.getByRole("link", { name: "Next shipment" })).toHaveAttribute(
      "href",
      "/portal/resources/shipments?id=ship-3&view=trouble",
    ),
  );
  expect(
    screen.getByRole("link", { name: "Previous shipment" }),
  ).toHaveAttribute(
    "href",
    "/portal/resources/shipments?id=ship-1&view=trouble",
  );
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Reem");
  expect(
    screen.getByText(String(core.shipment.recipient_id)).closest("details"),
  ).not.toHaveAttribute("open");
  expect(screen.getByText(/SAR\s0/)).toBeInTheDocument();
});

it("offers a change request only while the server allows one", () => {
  const types = (allowed: boolean) => ({
    request_types: [{ request_type: "reschedule_date", allowed }],
    requests: [],
  });
  const view = show(detail({ changes: types(true) }));
  expect(screen.getByTestId("portal-shipment-request-change")).toHaveAttribute(
    "href",
    "/portal/resources/shipments/change?id=ship-2",
  );
  view.unmount();
  show(detail({ changes: types(false) }));
  expect(screen.queryByTestId("portal-shipment-request-change")).toBeNull();
});

it("links staff to the changes that are open and says why the rest are not", () => {
  show(
    detail({
      staffChanges: [
        { key: "address", allowed: true, reason: null },
        { key: "cancel", allowed: false, reason: "window" },
      ],
    }),
  );
  const card = screen.getByTestId("portal-shipment-changes");
  expect(card.querySelector("a")).toHaveAttribute(
    "href",
    "/portal/operations/shipment-amend-cancel?shipment_id=ship-2",
  );
  expect(card).toHaveTextContent("Cancel: the time to cancel has passed");
});

it("explains route freeze on shipment detail when closed or partially open", () => {
  const closed = show(
    detail({
      shipment: { ...core.shipment, status: "pending" },
      staffChanges: [
        { key: "modify", allowed: false, reason: "routeFrozen" },
        { key: "cancel", allowed: false, reason: "routeFrozen" },
        { key: "return", allowed: false, reason: "status" },
      ],
    }),
  );
  const closedCard = screen.getByTestId("portal-shipment-changes");
  expect(closedCard).toHaveTextContent(
    "The delivery route is final. You can no longer change or cancel this shipment.",
  );
  expect(closedCard).not.toHaveTextContent("Nothing can be changed while the shipment is:");
  closed.unmount();

  show(
    detail({
      staffChanges: [
        { key: "reschedule", allowed: true, reason: null },
        { key: "cancel", allowed: false, reason: "routeFrozen" },
      ],
    }),
  );
  expect(screen.getByTestId("portal-shipment-changes")).toHaveTextContent(
    "Cancel: the delivery route is final",
  );
});

it("says the history failed instead of showing it empty", () => {
  show(<HistoryCard history={{ data: [], failed: true }} />);
  expect(screen.getByRole("alert")).toHaveTextContent(
    "We could not load the history.",
  );
  expect(screen.queryByText("Nothing has happened yet.")).toBeNull();
});
