import { parsePin, parseShortAddress } from "../../../apps/portal/app/resources/shipments/change/_parts/address-input";
import { applyProblem, readChange, reviewConfirmed } from "../../../apps/portal/app/operations/customer-shipment-changes/_parts/change-request";
import { blockedReason, readChanges } from "../../../apps/portal/app/operations/shipment-amend-cancel/_parts/operations";
import { inTypedOrder, latestUpdate, readNumbers, stepOf, unmatched } from "../../../apps/portal/app/tracking/_parts/lookup";

describe("new address input", () => {
  it.each([
    ["24.7136, 46.6753"],
    ["٢٤٫٧١٣٦، ٤٦٫٦٧٥٣"],
    ["https://maps.google.com/?q=24.7136,46.6753"],
    // The dropped pin wins over the centre of the view.
    ["https://www.google.com/maps/place/X/@24.1,46.1,17z/data=!3d24.7136!4d46.6753"],
    ["https://www.google.com/maps/search/24.7136,%2046.6753"],
  ])("reads a place from %s", (input) => {
    expect(parsePin(input)).toEqual({ lat: 24.7136, lng: 46.6753 });
  });

  it.each([[""], ["Riyadh"], ["124.7, 46.6"], ["https://maps.app.goo.gl/AbC123"]])("finds no place in %j", (input) => {
    expect(parsePin(input)).toBeNull();
  });

  it("accepts a short national address in the ways people type it", () => {
    expect(parseShortAddress(" rhnj-7781 ")).toBe("RHNJ7781");
    expect(parseShortAddress("RHNJ ٧٧٨١")).toBe("RHNJ7781");
    expect(parseShortAddress("RHN7781")).toBeNull();
  });
});

describe("change requests", () => {
  const row = {
    id: "case-1",
    resource_id: "shipment-1",
    status: "open",
    changed_fields: ["address.map_pin.lat", "address.map_pin.lng", "address.address_text", "notes"],
    metadata: {
      request_type: "location_change",
      notes: "Gate 2",
      before_snapshot: { address: { address_text: "Old", map_pin: { lat: 24.7, lng: 46.6 } } },
      requested_snapshot: { address: { address_text: "New", map_pin: { lat: 24.8, lng: 46.6 } } },
      current_snapshot: { address: { address_text: "Older", map_pin: { lat: 24.7, lng: 46.6 } } },
    },
  };

  it("joins the two pin numbers, keeps the note apart and sees that the shipment moved on", () => {
    const change = readChange(row);
    expect(change.lines).toEqual([
      { field: "address.map_pin", before: "24.7, 46.6", asked: "24.8, 46.6", current: "24.7, 46.6" },
      { field: "address.address_text", before: "Old", asked: "New", current: "Older" },
    ]);
    expect(change.notes).toBe("Gate 2");
    expect(change.movedOn).toBe(true);
    expect(change.distance).toBeCloseTo(11.1, 1);
    expect(change.outcome).toBe("pending_review");
  });

  it("counts a decision only when the answer is about this request and carries the shipment", () => {
    const answer = { ok: true, support_case_id: "case-1", outcome: "applied", current_snapshot: { status: "pending" } };
    expect(reviewConfirmed(answer, "case-1", "approved")).toBe(true);
    expect(reviewConfirmed(answer, "case-2", "approved")).toBe(false);
    expect(reviewConfirmed(answer, "case-1", "rejected")).toBe(false);
    expect(reviewConfirmed({ ...answer, current_snapshot: {} }, "case-1", "approved")).toBe(false);
    expect(reviewConfirmed({ ...answer, error: { code: "x" } }, "case-1", "approved")).toBe(false);
  });
  it("maps route-freeze apply failures to the dedicated route_frozen message key", () => {
    expect(applyProblem("shipment_route_frozen")).toBe("route_frozen");
    expect(applyProblem("shipment_status_not_allowed")).toBe("moved_on");
  });
});

describe("shipment changes by staff", () => {
  it("says why a change is closed", () => {
    const options = {
      policy: { delete_window_hours: 24 },
      operations: {
        modify: { allowed: true },
        cancel: { allowed: false, reason: "shipment_delete_window_expired" },
        address: { allowed: false, reason: "shipment_status_not_allowed", allowed_statuses: ["pending", "pending"] },
        reschedule: { allowed: false, reason: "shipment_route_frozen" },
      },
    } as unknown as Parameters<typeof blockedReason>[1];
    expect(blockedReason("modify", options)).toBeNull();
    expect(blockedReason("cancel", options)).toEqual({ key: "window", hours: 24 });
    expect(blockedReason("address", options)).toEqual({ key: "status", allowed: ["pending"] });
    expect(blockedReason("reschedule", options)).toEqual({ key: "routeFrozen" });
    expect(blockedReason("return", options)).toEqual({ key: "unknown" });
    expect(
      blockedReason("modify", {
        operations: { modify: { allowed: false, reason: "shipment_route_snapshot_unavailable" } },
      } as unknown as Parameters<typeof blockedReason>[1])
    ).toEqual({ key: "unknown" });
    expect(
      blockedReason("modify", {
        operations: { modify: { allowed: false, reason: "something_new" } },
      } as unknown as Parameters<typeof blockedReason>[1])
    ).toEqual({ key: "other" });
  });

  it("sends only filled boxes and refuses broken JSON", () => {
    const form = new FormData();
    form.set("special_instructions", " Call first ");
    form.set("cod_amount", "");
    form.set("metadata_json", '{"a":1}');
    expect(readChanges(form)).toEqual({ special_instructions: "Call first", metadata: { a: 1 } });
    form.set("metadata_json", "{a");
    expect(() => readChanges(form)).toThrow();
  });
});

describe("tracking lookup", () => {
  const rows = [
    { id: "2", tracking_number: "B2", client_reference_number: "ref-9" },
    { id: "1", tracking_number: "A1" },
  ];

  it("splits a paste into numbers, once each", () => {
    expect(readNumbers("A1, b2\nB2\t A1؛C3  ")).toEqual(["A1", "b2", "C3"]);
    expect(readNumbers("  ")).toEqual([]);
  });

  it("keeps the typed order and names what was not found", () => {
    expect(inTypedOrder(["a1", "REF-9"], rows).map((row) => row.id)).toEqual(["1", "2"]);
    expect(unmatched(["a1", "REF-9", "C3"], rows)).toEqual(["C3"]);
  });

  it("shows no line for a shipment that will not be delivered", () => {
    expect(stepOf("delivered")).toBe(3);
    expect(stepOf("pending")).toBe(0);
    expect(stepOf("cancelled")).toBeNull();
  });

  it("takes the newest shipment event and leaves staff and system records out", () => {
    expect(
      latestUpdate([
        { event_source: "shipment_action", event_type: "pickup", event_time: "2026-12-01T10:00:00Z", metadata: { canonical_status: "picked_up" } },
        { event_source: "shipment_action", event_type: "created", event_time: "2026-12-01T08:00:00Z" },
        { event_source: "support_case", event_type: "note", event_time: "2026-12-02T08:00:00Z" },
      ])
    ).toEqual({ time: "2026-12-01T10:00:00Z", status: "picked_up", type: "pickup" });
    expect(latestUpdate(null)).toBeNull();
  });
});
