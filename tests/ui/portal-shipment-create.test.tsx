import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { ShipmentCreate } from "../../apps/portal/app/resources/shipments/new/_parts/shipment-create";
import create from "../../apps/portal/messages/areas/en/shipment-create.json";
import kit from "../../apps/portal/messages/areas/en/kit.json";
import { renderWithIntl } from "./test-utils";

const createShipment = jest.fn();
const shipmentCreateOptions = jest.fn();
const listResource = jest.fn();

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({ createShipment, shipmentCreateOptions, listResource }),
}));

const offering = (id: string) => ({ id, display_name: `Service ${id}`, service_level_key: "standard", service_level_name: "Standard" });
const options = (count = 1) => ({
  service_offerings: Array.from({ length: count }, (_, index) => offering(String(index + 1))),
  cod: { currency: "SAR", max_amount: 100000 },
  phone_prefix: "+966",
});

function open(capabilities = ["shipments.create"]) {
  renderWithIntl(
    <PortalContextProvider value={{ basePath: "", userId: "user-1", timeZone: "Asia/Riyadh", organization: null, scopeType: "sender", scopeId: "s", capabilities }}>
      <ShipmentCreate back="/resources/shipments" />
    </PortalContextProvider>,
    { messages: { portal: { create, kit } } }
  );
}

const field = (name: string) => screen.getByRole("textbox", { name: new RegExp(`^${name}`) });
const submit = () => screen.getByTestId("portal-shipment-manual-create-submit");

async function fill(user: ReturnType<typeof userEvent.setup>, reference = "") {
  await screen.findByRole("radio", { name: /Service 1/ });
  await user.type(field(create.fields.name), "Sara Test");
  await user.type(field(create.fields.phone), "0501234567");
  await user.type(field(create.fields.city), "Riyadh");
  await user.type(field(create.fields.line1), "King Fahd Road 12");
  if (reference) await user.type(field(create.fields.reference), reference);
}

beforeEach(() => {
  jest.resetAllMocks();
  shipmentCreateOptions.mockResolvedValue(options());
  listResource.mockResolvedValue({ items: [] });
});

test("two taps create one shipment, and another one keeps the service", async () => {
  const user = userEvent.setup();
  createShipment.mockResolvedValue({ status: "shipment_created", operation: "inserted", shipment_id: "id-1", tracking_number: "26000001R" });
  open();
  await fill(user);
  expect(screen.getByRole("radio", { name: /Service 1/ })).toBeChecked();
  const form = screen.getByTestId("portal-shipment-manual-create-form");
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(await screen.findByText("26000001R")).toBeInTheDocument();
  expect(createShipment).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("link", { name: create.done.open })).toHaveAttribute("href", "/resources/shipments?id=id-1");

  await user.click(screen.getByRole("button", { name: create.done.another }));
  expect(field(create.fields.name)).toHaveValue("");
  expect(screen.getByRole("radio", { name: /Service 1/ })).toBeChecked();
});

test("a submit with missing details sends nothing and moves to the first one", async () => {
  const user = userEvent.setup();
  open();
  await screen.findByRole("radio", { name: /Service 1/ });
  await user.click(submit());
  expect(createShipment).not.toHaveBeenCalled();
  expect(field(create.fields.name)).toHaveFocus();
  expect(field(create.fields.name)).toHaveAccessibleDescription(create.errors.nameRequired);
});

test("a server error goes to its field and keeps what was typed", async () => {
  const user = userEvent.setup();
  createShipment.mockRejectedValue({ code: "23505", message: "client_reference_in_use" });
  open();
  await fill(user, "ORD-1");
  await user.click(submit());
  await waitFor(() => expect(field(create.fields.reference)).toHaveAccessibleDescription(create.errors.referenceUsed));
  expect(field(create.fields.reference)).toHaveFocus();
  expect(field(create.fields.name)).toHaveValue("Sara Test");
  expect(submit()).toBeEnabled();
});

test("a repeated reference links to the first shipment", async () => {
  const user = userEvent.setup();
  createShipment.mockResolvedValue({ status: "shipment_exists", shipment_id: "id-9", tracking_number: "26000009R" });
  open();
  await fill(user, "ORD-1");
  await user.click(submit());
  expect(await screen.findByRole("link", { name: /26000009R/ })).toHaveAttribute("href", "/resources/shipments?id=id-9");
  expect(screen.queryByText(create.done.title)).not.toBeInTheDocument();
});

test("after a lost reply it can be sent again only with a reference", async () => {
  const user = userEvent.setup();
  createShipment.mockRejectedValue({ code: "", message: "TypeError: Failed to fetch" });
  open();
  await fill(user);
  await user.click(submit());
  expect(await screen.findByText(create.unconfirmed.look)).toBeInTheDocument();
  expect(submit()).toBeDisabled();
  fireEvent.submit(screen.getByTestId("portal-shipment-manual-create-form"));
  expect(createShipment).toHaveBeenCalledTimes(1);
});

test("with a reference, checking again sends the same details and finds the shipment", async () => {
  const user = userEvent.setup();
  createShipment.mockRejectedValueOnce(new Error("Operation timed out."));
  createShipment.mockResolvedValueOnce({ status: "shipment_exists", shipment_id: "id-1", tracking_number: "26000001R" });
  open();
  await fill(user, "ORD-1");
  await user.click(submit());
  await user.click(await screen.findByRole("button", { name: create.unconfirmed.check }));
  expect(await screen.findByText("26000001R")).toBeInTheDocument();
  expect(createShipment.mock.calls[1]).toEqual(createShipment.mock.calls[0]);
});

test("services that did not load show an error with a retry, not an empty list", async () => {
  const user = userEvent.setup();
  shipmentCreateOptions.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(options(5));
  open();
  expect(await screen.findByText(create.services.failed)).toBeInTheDocument();
  expect(screen.queryByText(create.services.none)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: create.retry }));
  expect(await screen.findByRole("combobox", { name: create.fields.service })).toHaveValue("");
});

test("someone without the permission sees why", () => {
  open(["shipments.read"]);
  expect(screen.getByText(create.denied)).toBeInTheDocument();
  expect(shipmentCreateOptions).not.toHaveBeenCalled();
});
