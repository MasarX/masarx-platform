import {
  allowedVisibility,
  lowestOfferId,
  parseNumber,
  timeline,
  toInstant,
} from "../../apps/portal/app/marketplace/_parts/records";
import {
  readDetails,
  schemaFields,
  startValues,
} from "../../apps/portal/app/marketplace/_parts/schema";

const offer = (
  id: string,
  amount: unknown,
  extra = {},
  status = "submitted",
) => ({
  id,
  status,
  pricing: { amount, currency: "SAR", rate_basis: "block", ...extra },
});

describe("lowest offer", () => {
  it("ranks only offers priced the same way", () => {
    expect(lowestOfferId([offer("a", 900), offer("b", "850")])).toBe("b");
    expect(
      lowestOfferId([offer("a", 900), offer("b", 850, { currency: "USD" })]),
    ).toBeNull();
    expect(
      lowestOfferId([
        offer("a", 900),
        offer("b", 5, { rate_basis: "shipment" }),
      ]),
    ).toBeNull();
    expect(lowestOfferId([offer("a", 900), offer("b", null)])).toBeNull();
    expect(lowestOfferId([offer("a", 900), offer("b", 900)])).toBeNull();
  });
  it("ignores offers that were withdrawn", () => {
    expect(
      lowestOfferId([offer("a", 900), offer("b", 100, {}, "withdrawn")]),
    ).toBeNull();
  });
});

describe("request kind form", () => {
  const fields = schemaFields({
    required: ["starts_at", "ends_at", "count"],
    properties: {
      notes: { type: "string" },
      count: { type: "integer", minimum: 1 },
      ends_at: { type: "string", format: "date-time" },
      starts_at: { type: "string", format: "date-time" },
      tier: { type: "integer", enum: [1, 2], default: 2 },
      skills: { type: "array", items: { type: "string" } },
      guidance: { type: "object", additionalProperties: true },
    },
  });

  it("follows the configured fields: required first, notes last, nothing unfillable", () => {
    expect(fields.map((field) => field.key)).toEqual([
      "starts_at",
      "ends_at",
      "count",
      "tier",
      "skills",
      "notes",
    ]);
  });
  it("sends typed values in the configured types and the organization's time zone", () => {
    const values = {
      ...startValues(fields),
      starts_at: "2027-01-05T08:00",
      ends_at: "2027-01-05T16:00",
      count: "٦٠",
      skills: "fragile، cold_chain",
    };
    expect(readDetails(fields, values, "Asia/Riyadh")).toEqual({
      errors: {},
      details: {
        starts_at: "2027-01-05T05:00:00.000Z",
        ends_at: "2027-01-05T13:00:00.000Z",
        count: 60,
        tier: 2,
        skills: ["fragile", "cold_chain"],
      },
    });
  });
  it("names the first problem of each field", () => {
    expect(
      readDetails(
        fields,
        {
          starts_at: "2027-01-05T08:00",
          ends_at: "2027-01-05T07:00",
          count: "0",
        },
        "UTC",
      ).errors,
    ).toEqual({ ends_at: "order", count: "min" });
    expect(readDetails(fields, { count: "1.5" }, "UTC").errors).toEqual({
      starts_at: "required",
      ends_at: "required",
      count: "integer",
    });
  });
});

it("keeps wall-clock time across a daylight saving change", () => {
  expect(toInstant("2027-03-28T12:00", "Europe/Berlin")).toBe(
    "2027-03-28T10:00:00.000Z",
  );
  expect(toInstant("", "UTC")).toBeNull();
});

it("reads Arabic digits and refuses text", () => {
  expect(parseNumber("١٬٨٥٠٫٥")).toBe(1850.5);
  expect(parseNumber("abc")).toBeNull();
});

it("offers public visibility only when it is turned on", () => {
  expect(allowedVisibility(undefined)).toEqual([
    "private_pool",
    "curated_network",
  ]);
  expect(
    allowedVisibility({
      allow_curated_network_release: false,
      allow_public_release: true,
    }),
  ).toEqual(["private_pool", "public"]);
});

it("puts the later step first when two were saved at the same moment", () => {
  const at = "2026-12-25T01:00:00Z";
  const events = timeline({
    request: { created_at: "2026-12-24T01:00:00Z" },
    awards: [{ created_at: at, accepted_at: at }],
  });
  expect(events.map((entry) => entry.event)).toEqual([
    "accepted",
    "awarded",
    "created",
  ]);
});
