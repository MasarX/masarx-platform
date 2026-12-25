import {
  checkRows,
  lostZero,
  matchHeadings,
  missingFields,
  rowIssues,
  SHIPMENT_FIELDS,
  toRowOverrides,
} from "../../apps/portal/app/imports/new/_parts/shipment-file";
import {
  fillOf,
  ownerLocked,
  pickOwner,
  resolveOwner,
  setFill,
  unmatched,
  type TargetField,
} from "../../apps/portal/app/imports/new/_parts/data-rules";
import enImport from "../../apps/portal/messages/areas/en/import.json";
import arImport from "../../apps/portal/messages/areas/ar/import.json";
import enMapping from "../../apps/portal/messages/areas/en/mapping.json";
import arMapping from "../../apps/portal/messages/areas/ar/mapping.json";

const keys = (value: unknown, path = ""): string[] =>
  typeof value === "object" && value
    ? Object.entries(value).flatMap(([key, child]) =>
        keys(child, `${path}.${key}`),
      )
    : [path];

test("the template's headings and common Arabic ones match by themselves", () => {
  const template = SHIPMENT_FIELDS.map((field) => field.key);
  expect(Object.keys(matchHeadings(template))).toHaveLength(template.length);
  const arabic = matchHeadings([
    "رقم الطلب",
    "اسم المستلم",
    "رقم الجوال",
    "العنوان",
    "المدينة",
    "هدية",
  ]);
  expect(missingFields(arabic)).toEqual([]);
  expect(Object.values(arabic)).not.toContain("هدية");
});

test("finds the phone that lost its first 0 and a reference used twice", () => {
  expect(lostZero("512345678")).toBe(true);
  expect(lostZero("0512345678")).toBe(false);
  const rows = [
    {
      reference: "A",
      recipient_name: "One",
      recipient_phone: "0512345678",
      destination_line1: "S",
      destination_city: "C",
    },
    {
      reference: "a",
      recipient_name: "Two",
      recipient_phone: "12",
      destination_line1: "S",
      destination_city: "C",
    },
  ];
  const matched = matchHeadings(Object.keys(rows[0]!));
  expect(
    checkRows(rows, matched, {})
      .get(2)
      ?.map((issue) => issue.code),
  ).toEqual(["recipient_phone_invalid", "duplicate_identity_in_file"]);
  const fixes = { 2: { reference: "B", recipient_phone: "0512345679" } };
  expect(checkRows(rows, matched, fixes).size).toBe(0);
  expect(toRowOverrides(fixes)).toEqual({
    "2": {
      client_reference_number: "B",
      "recipient.phone_number": "0512345679",
    },
  });
});

test("rows past the server's first 25 are named from the file, and the rest are counted", () => {
  const shown = Array.from({ length: 25 }, (_, index) => ({
    row_number: index + 1,
    action: "create",
  }));
  const own = new Map([
    [3, [{ code: "recipient_phone_invalid", field: "recipient_phone" }]],
    [40, [{ code: "recipient_phone_invalid", field: "recipient_phone" }]],
  ]);
  const found = rowIssues({ blocked_count: 2, rows: shown }, own);
  // Row 3 passed on the server, so the page does not overrule it.
  expect([...found.rows.keys()]).toEqual([40]);
  expect(found.unnamed).toBe(1);
});

test("the person's own place wins over a chosen owner", () => {
  const resource = {
    key: "shipments",
    relation: "public.shipments",
    scope_columns: {
      tenant: "organization_id",
      client: "client_id",
      sender: "sender_id",
    },
  };
  const me = {
    org: { id: "org" },
    access_scope: { scope_type: "client", scope_id: "c-1" },
  } as never;
  expect(
    resolveOwner(me, resource, { tenant: "other", client: "c-2" }),
  ).toEqual({ tenant: "org", client: "c-1" });
  expect(ownerLocked(me, "client")).toBe(true);
  expect(ownerLocked(me, "sender")).toBe(false);
  expect(pickOwner({ client: "c", sender: "s" }, "client", "d")).toEqual({
    client: "d",
  });
});

test("a required field needs a column or a value that is not empty", () => {
  const field = {
    target: "status",
    column: { key: "status" },
    node: null,
    required: true,
    byOwner: false,
  } as TargetField;
  let rules = setFill([], "status", { kind: "same", value: "" });
  expect(unmatched([field], rules)).toHaveLength(1);
  rules = setFill(rules, "status", { kind: "same", value: "pending" });
  expect(unmatched([field], rules)).toHaveLength(0);
  expect(fillOf(setFill(rules, "status", { kind: "none" }), "status")).toEqual({
    kind: "none",
  });
});

test.each([
  ["import", enImport, arImport],
  ["mapping", enMapping, arMapping],
])("%s has the same words in both languages", (_name, en, ar) => {
  expect(keys(ar).sort()).toEqual(keys(en).sort());
});
