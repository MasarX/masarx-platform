import type {
  UiCreateShipmentResult,
  UiShipmentCreateOptions,
} from "@masarx/api";

/** Everything typed or picked on the page. Kept as text until it is sent. */
export type Draft = {
  senderId: string;
  senderName: string;
  clientId: string;
  clientName: string;
  name: string;
  phone: string;
  email: string;
  city: string;
  district: string;
  line1: string;
  shortCode: string;
  directions: string;
  service: string;
  cod: boolean;
  amount: string;
  reference: string;
  serviceType: string;
  status: string;
  trackingNumber: string;
  carrierReference: string;
  latitude: string;
  longitude: string;
};

export const EMPTY_DRAFT: Draft = {
  senderId: "",
  senderName: "",
  clientId: "",
  clientName: "",
  name: "",
  phone: "",
  email: "",
  city: "",
  district: "",
  line1: "",
  shortCode: "",
  directions: "",
  service: "",
  cod: false,
  amount: "",
  reference: "",
  serviceType: "",
  status: "pending",
  trackingNumber: "",
  carrierReference: "",
  latitude: "",
  longitude: "",
};

/** Page order: the first field with an error gets the focus. */
export const FIELD_ORDER = [
  "senderId",
  "name",
  "phone",
  "email",
  "city",
  "district",
  "line1",
  "shortCode",
  "directions",
  "service",
  "amount",
  "reference",
  "clientId",
  "trackingNumber",
  "carrierReference",
  "latitude",
  "longitude",
] as const;
export type FieldKey = (typeof FIELD_ORDER)[number];
/** Values are keys of `portal.create.errors`. */
export type FieldErrors = Partial<Record<FieldKey, string>>;

export const MORE_FIELDS: ReadonlySet<FieldKey> = new Set([
  "clientId",
  "trackingNumber",
  "carrierReference",
  "latitude",
  "longitude",
]);

export type Rules = {
  /** Holds shipments.write: may also set identifiers, status and coordinates. */
  staff: boolean;
  /** No client or sender of their own, so one has to be picked. */
  needsOwner: boolean;
  options: UiShipmentCreateOptions | null;
};

/** Arabic and Persian digits and separators as the server and other systems read them. */
export function toLatinDigits(value: string): string {
  return value
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, ".")
    .replace(/٬/g, ",");
}

const clean = (value: string) => value.trim().replace(/\s+/g, " ");
const cleanPhone = (value: string) =>
  toLatinDigits(value)
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();

/** "1,250.50" and "١٢٥٠٫٥" as a plain amount; null when it is not one. */
export function readAmount(value: string): string | null {
  const text = toLatinDigits(value).trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(text)) return null;
  return text.replace(/,/g, "");
}

const THREE_DECIMALS = new Set([
  "BHD",
  "IQD",
  "JOD",
  "KWD",
  "LYD",
  "OMR",
  "TND",
]);

/** The forms the server accepts: local with a leading 0, or international with + or the country's prefix. */
export function isPhone(value: string, prefix: string | null): boolean {
  const text = cleanPhone(value);
  if (!/^\+?[0-9 ().-]+$/.test(text)) return false;
  const digits = text.replace(/\D/g, "");
  const country = (prefix ?? "").replace(/\D/g, "");
  let full = "";
  if (text.startsWith("+")) full = digits;
  else if (digits.startsWith("00")) full = digits.slice(2);
  else if (country && digits.startsWith(country)) full = digits;
  else if (digits.startsWith("0"))
    full = country ? country + digits.slice(1) : digits.slice(1);
  return /^[1-9]\d{7,14}$/.test(full);
}

const isCoordinate = (value: string, limit: number) => {
  const text = toLatinDigits(value).trim();
  return /^-?\d+(?:\.\d+)?$/.test(text) && Math.abs(Number(text)) <= limit;
};

export function validate(
  draft: Draft,
  { staff, needsOwner, options }: Rules,
): FieldErrors {
  const errors: FieldErrors = {};
  const phone = cleanPhone(draft.phone);
  const email = draft.email.trim();
  const code = draft.shortCode.replace(/\s/g, "");

  if (needsOwner && !draft.senderId && !draft.clientId)
    errors.senderId = "senderRequired";
  if (!clean(draft.name)) errors.name = "nameRequired";
  else if (clean(draft.name).length > 120) errors.name = "nameTooLong";
  if (!phone) errors.phone = "phoneRequired";
  else if (!isPhone(phone, options?.phone_prefix ?? null))
    errors.phone = "phoneInvalid";
  if (
    email &&
    (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
  )
    errors.email = "emailInvalid";
  if (!clean(draft.city)) errors.city = "cityRequired";
  if (!clean(draft.line1)) errors.line1 = "streetRequired";
  if (code && !/^[A-Za-z]{4}\d{4}$/.test(toLatinDigits(code)))
    errors.shortCode = "shortCodeInvalid";
  if (!draft.service)
    errors.service = options ? "serviceRequired" : "servicesNotLoaded";
  if (draft.cod) {
    const amount = readAmount(draft.amount);
    const decimals = THREE_DECIMALS.has(options?.cod.currency ?? "") ? 3 : 2;
    if (!draft.amount.trim()) errors.amount = "amountRequired";
    else if (
      !amount ||
      Number(amount) <= 0 ||
      (amount.split(".")[1] ?? "").replace(/0+$/, "").length > decimals
    )
      errors.amount = "amountInvalid";
    else if (options && Number(amount) > options.cod.max_amount)
      errors.amount = "amountTooLarge";
  }
  if (clean(draft.reference).length > 120)
    errors.reference = "referenceTooLong";
  if (staff && (draft.latitude.trim() || draft.longitude.trim())) {
    if (!isCoordinate(draft.latitude, 90)) errors.latitude = "latitudeInvalid";
    if (!isCoordinate(draft.longitude, 180))
      errors.longitude = "longitudeInvalid";
  }
  return errors;
}

/** Tracking, carrier number and status are only sent for staff; the server assigns them for everyone else. */
export function buildRequest(draft: Draft, { staff, options }: Rules) {
  const optional = (value: string) => value.trim() || undefined;
  const latitude = Number(toLatinDigits(draft.latitude));
  const longitude = Number(toLatinDigits(draft.longitude));
  return {
    clientId: draft.senderId ? null : draft.clientId || null,
    senderId: draft.senderId || null,
    serviceOfferingId: draft.service,
    clientReferenceNumber: draft.reference.trim() || null,
    recipient: {
      name: clean(draft.name),
      phone: cleanPhone(draft.phone),
      email: optional(draft.email),
    },
    ...(draft.cod
      ? {
          cod: {
            amount: readAmount(draft.amount) ?? "",
            currency: options?.cod.currency ?? undefined,
          },
        }
      : {}),
    destinationAddress: {
      line1: clean(draft.line1),
      city: clean(draft.city),
      district: optional(draft.district),
      sa_short_code: optional(
        toLatinDigits(draft.shortCode).replace(/\s/g, "").toUpperCase(),
      ),
      additional_directions: optional(draft.directions),
      ...(staff && draft.latitude.trim()
        ? { latitude, longitude, coordinates: { latitude, longitude } }
        : {}),
    },
    ...(staff
      ? {
          serviceType: draft.serviceType || null,
          status: draft.status || null,
          trackingNumber: draft.trackingNumber.trim() || null,
          carrierReferenceNumber: draft.carrierReference.trim() || null,
          metadata: { source: "ui.manual_create" },
        }
      : {}),
  };
}

export type Outcome =
  | { kind: "created"; id: string; trackingNumber: string }
  | { kind: "exists"; id: string; trackingNumber: string }
  /** It may or may not have been made, so nothing is sent again without a reference to match on. */
  | { kind: "unconfirmed" };

export function readOutcome(
  result: UiCreateShipmentResult | null | undefined,
): Outcome {
  const id = String(result?.shipment_id ?? "").trim();
  const trackingNumber = String(result?.tracking_number ?? "").trim();
  if (!id) return { kind: "unconfirmed" };
  if (result?.status === "shipment_exists")
    return { kind: "exists", id, trackingNumber };
  if (result?.status !== "shipment_created") return { kind: "unconfirmed" };
  // Staff get the shipment that already holds the reference or tracking number under the same status.
  return {
    kind: String(result.operation ?? "").startsWith("reused")
      ? "exists"
      : "created",
    id,
    trackingNumber,
  };
}

const SERVER_ERRORS: Record<string, [FieldKey, string]> = {
  recipient_required: ["name", "nameRequired"],
  recipient_invalid: ["name", "nameRequired"],
  recipient_name_required: ["name", "nameRequired"],
  recipient_name_too_long: ["name", "nameTooLong"],
  recipient_phone_required: ["phone", "phoneRequired"],
  recipient_phone_invalid: ["phone", "phoneInvalid"],
  recipient_email_invalid: ["email", "emailInvalid"],
  cod_invalid: ["amount", "amountInvalid"],
  cod_amount_invalid: ["amount", "amountInvalid"],
  cod_amount_too_large: ["amount", "amountTooLarge"],
  cod_currency_invalid: ["amount", "currencyInvalid"],
  destination_address_required: ["line1", "streetRequired"],
  "destination_address requires line1 and city": ["line1", "streetRequired"],
  shipment_create_input_too_long: ["directions", "tooLong"],
  client_reference_in_use: ["reference", "referenceUsed"],
};

export type Failure =
  | { kind: "field"; field: FieldKey; error: string }
  /** `error` is a key of `portal.create.failures`. */
  | {
      kind: "refused";
      error: "notAllowed" | "inactive" | "outdated" | "failed";
    }
  | { kind: "unconfirmed" };

/** A database error means nothing was saved. Anything else, such as a lost connection, leaves the outcome open. */
export function readFailure(error: unknown): Failure {
  const record = (error && typeof error === "object" ? error : {}) as {
    code?: unknown;
    message?: unknown;
  };
  const code = String(record.code ?? "");
  const message = String(record.message ?? "");
  const answered =
    (/^[0-9A-Z]{5}$/.test(code) && !/^(08|57P)/.test(code)) ||
    /^PGRST[1-9]\d\d$/.test(code);
  if (!answered) return { kind: "unconfirmed" };

  const known = SERVER_ERRORS[message];
  if (known) return { kind: "field", field: known[0], error: known[1] };
  if (code === "23503" && message.startsWith("service offering"))
    return { kind: "field", field: "service", error: "serviceGone" };
  if (message.includes("requires client_id"))
    return { kind: "field", field: "senderId", error: "senderRequired" };
  if (message.startsWith("address coordinates"))
    return { kind: "field", field: "latitude", error: "latitudeInvalid" };
  if (/(sender|client) is inactive$/.test(message))
    return { kind: "refused", error: "inactive" };
  if (code === "42501" || /^PGRST30\d$/.test(code))
    return { kind: "refused", error: "notAllowed" };
  if (
    /^(shipment_create_(field|identifier)_not_allowed|recipient_ambiguous)$/.test(
      message,
    )
  )
    return { kind: "refused", error: "outdated" };
  return { kind: "refused", error: "failed" };
}
