import {
  buildRequest,
  EMPTY_DRAFT,
  isPhone,
  readAmount,
  readFailure,
  readOutcome,
  validate,
  type Draft,
} from "../../apps/portal/app/resources/shipments/new/_parts/draft";

const options = {
  service_offerings: [{ id: "service-1", display_name: "Next day", service_level_key: "standard", service_level_name: "Standard" }],
  cod: { currency: "SAR", max_amount: 100000 },
  phone_prefix: "+966",
};
const sender = { staff: false, needsOwner: false, options };
const staff = { staff: true, needsOwner: true, options };
const draft: Draft = { ...EMPTY_DRAFT, name: " Sara  Test ", phone: "٠٥٠١٢٣٤٥٦٧", city: "Riyadh", line1: "King Fahd Road 12", service: "service-1" };

test.each([
  ["1250.5", "1250.5"],
  ["١٬٢٥٠٫٥", "1250.5"],
  ["۱۲۵", "125"],
  ["1,250", "1250"],
  ["12,50", null],
  ["-5", null],
  ["abc", null],
])("reads the amount %s", (typed, amount) => {
  expect(readAmount(typed)).toBe(amount);
});

test.each([
  ["0501234567", true],
  ["۰۵۰۱۲۳۴۵۶۷", true],
  ["+966 50 123 4567", true],
  ["00971501234567", true],
  ["966501234567", true],
  ["501234567", false],
  ["05012", false],
  ["05x1234567", false],
])("checks the phone %s", (typed, valid) => {
  expect(isPhone(typed, "+966")).toBe(valid);
});

test("asks for what is missing, and for a sender only from staff without one", () => {
  expect(validate(EMPTY_DRAFT, sender)).toEqual({
    name: "nameRequired", phone: "phoneRequired", city: "cityRequired", line1: "streetRequired", service: "serviceRequired",
  });
  expect(validate(draft, sender)).toEqual({});
  expect(validate(draft, staff)).toEqual({ senderId: "senderRequired" });
  expect(validate({ ...draft, clientId: "client-1" }, staff)).toEqual({});
  expect(validate({ ...EMPTY_DRAFT }, { ...sender, options: null }).service).toBe("servicesNotLoaded");
});

test.each([
  ["", "amountRequired"],
  ["0", "amountInvalid"],
  ["1.234", "amountInvalid"],
  ["100001", "amountTooLarge"],
  ["1.50", undefined],
])("checks the cash amount %s", (amount, error) => {
  expect(validate({ ...draft, cod: true, amount }, sender).amount).toBe(error);
});

test("a sender's request never carries tracking, carrier number, status or metadata", () => {
  const request = buildRequest({ ...draft, cod: true, amount: "١٢٥٠٫٥", shortCode: "rhma 3184", trackingNumber: "T1", carrierReference: "C1" }, sender);
  expect(request).toMatchObject({
    recipient: { name: "Sara Test", phone: "0501234567" },
    cod: { amount: "1250.5", currency: "SAR" },
    destinationAddress: { line1: "King Fahd Road 12", city: "Riyadh", sa_short_code: "RHMA3184" },
    serviceOfferingId: "service-1",
  });
  for (const key of ["trackingNumber", "carrierReferenceNumber", "status", "metadata"]) expect(request).not.toHaveProperty(key);
});

test("staff can set identifiers and coordinates, and the sender decides the client", () => {
  const request = buildRequest({ ...draft, senderId: "sender-1", clientId: "client-1", trackingNumber: " T1 ", latitude: "24.7", longitude: "46.6" }, staff);
  expect(request).toMatchObject({ senderId: "sender-1", clientId: null, trackingNumber: "T1", status: "pending" });
  expect(request.destinationAddress).toMatchObject({ latitude: 24.7, longitude: 46.6 });
});

test("only a created shipment counts as created", () => {
  const made = { shipment_id: "s1", tracking_number: "T1" };
  expect(readOutcome({ ...made, status: "shipment_created", operation: "inserted" })).toEqual({ kind: "created", id: "s1", trackingNumber: "T1" });
  expect(readOutcome({ ...made, status: "shipment_created", operation: "reused_client_reference" }).kind).toBe("exists");
  expect(readOutcome({ ...made, status: "shipment_exists" }).kind).toBe("exists");
  expect(readOutcome({ ...made, status: "failed" })).toEqual({ kind: "unconfirmed" });
  expect(readOutcome({ status: "shipment_created" })).toEqual({ kind: "unconfirmed" });
  expect(readOutcome(null)).toEqual({ kind: "unconfirmed" });
});

test.each([
  [{ code: "22023", message: "recipient_phone_invalid" }, { kind: "field", field: "phone", error: "phoneInvalid" }],
  [{ code: "22023", message: "cod_amount_too_large" }, { kind: "field", field: "amount", error: "amountTooLarge" }],
  [{ code: "23505", message: "client_reference_in_use" }, { kind: "field", field: "reference", error: "referenceUsed" }],
  [{ code: "23503", message: "service offering x is unavailable for organization y" }, { kind: "field", field: "service", error: "serviceGone" }],
  [{ code: "42501", message: "ui_create_shipment_v1 sender is inactive" }, { kind: "refused", error: "inactive" }],
  [{ code: "42501", message: "capability denied" }, { kind: "refused", error: "notAllowed" }],
  [{ code: "P0001", message: "something else" }, { kind: "refused", error: "failed" }],
  [{ code: "", message: "TypeError: Failed to fetch" }, { kind: "unconfirmed" }],
  [{ code: "PGRST000", message: "connection" }, { kind: "unconfirmed" }],
  [new Error("Operation timed out."), { kind: "unconfirmed" }],
])("reads the failure %j", (error, failure) => {
  expect(readFailure(error)).toEqual(failure);
});
