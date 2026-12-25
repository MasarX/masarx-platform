import { lastAddress, pickupInput, pickupProblems } from "../../apps/portal/app/operations/pickups/_parts/new-pickup";
import { suggestRun } from "../../apps/portal/app/operations/pickups/_parts/new-run";
import { mergeRows } from "../../apps/portal/app/operations/pickups/_parts/use-pickups";
import { firstExceptionList, listOptions } from "../../apps/portal/app/resources/_parts/areas";
import { assignmentCall, canAssign, pickupOwned } from "../../apps/portal/app/resources/_parts/assign-dialog";
import { outcomeOf, runEach, runFields, runPayload, runsHere, takesMany } from "../../apps/portal/app/resources/_parts/run-action";
import { transferStep } from "../../apps/portal/app/resources/_parts/use-transfer-step";
import { changedFields, orderColumns, possibleCommands, searchKeys, titleKey } from "../../apps/portal/app/resources/_parts/resource-spec";
import { fromZonedInput, toZonedInput } from "../../apps/portal/app/resources/_parts/zoned";
import { safeReturn, splitNumbers, transferProblem } from "../../apps/portal/app/resources/warehouse_transfers/new/_parts/new-transfer";
import { suggestCode } from "../../apps/portal/app/resources/warehouse_transfers/new/_parts/suggest-code";
import { buildListFilters, EMPTY_LIST_STATE } from "../../apps/portal/app/_kit/workbench-state";

const context = (capabilities: string[]) =>
  ({ me: { capabilities, org: { id: "org-1" } }, safeBasePath: "/portal", t: (key: string) => key }) as never;

describe("registry list helpers", () => {
  test("search looks only in registered word filters", () => {
    expect(searchKeys([{ key: "code" }, { key: "status" }, { key: "branch_id" }, { key: "tracking_number" }])).toEqual(["code", "tracking_number"]);
  });

  test("a list opens with the record's name, then its status, and never with raw data", () => {
    const columns = ["id", "created_at", "status", "metadata", "branch_id", "code", "organization_id"].map((key) => ({ key }));
    expect(titleKey(columns)).toBe("code");
    expect(orderColumns(columns).map((column) => column.key)).toEqual(["code", "status", "branch_id", "created_at"]);
  });

  test("only actions that can work now are offered", () => {
    const commands = [{ key: "warehouse_transfers.dispatch" }, { key: "warehouse_transfers.scan_arrival" }, { key: "anything.else" }];
    expect(possibleCommands(commands, [{ status: "draft" }]).map((command) => command.key)).toEqual(["warehouse_transfers.dispatch", "anything.else"]);
    expect(possibleCommands(commands, [{ status: "draft" }, { status: "in_transit" }]).map((command) => command.key)).toEqual(["anything.else"]);
  });

  test("an edit sends only what changed", () => {
    expect(changedFields({ name: "A", tags: ["x"], note: "" }, { name: "B", tags: ["x"], note: "" })).toEqual({ name: "B" });
  });

  test("extra conditions of a view join the filter tree", () => {
    const rule = { type: "rule", key: "driver_user_id", op: "is_null" } as never;
    expect(JSON.stringify(buildListFilters({ ...EMPTY_LIST_STATE, extra: [rule] } as never))).toContain("is_null");
  });
});

describe("actions on many records", () => {
  const command = (key: string, fields: object[] = [], params = {}) => ({ key, label: key, execution: { type: "rpc", rpc: "do_it", params, input_schema: { fields } } }) as never;

  test("each record is one call with the fixed and the typed answers, empty ones left out", () => {
    expect(runPayload(command("a.b", [], { response_status: "refused" }), "routes", "r1", { why: " ill ", note: " " })).toEqual({
      p_action_key: "a.b", p_resource_key: "routes", p_selection_ids: ["r1"], p_selection_id: "r1", p_selection_count: 1, p_params: { response_status: "refused", why: "ill" },
    });
  });

  test("answers keep the order of the records and one failure does not stop the rest", async () => {
    const progress: number[] = [];
    // The first record answers last.
    let answerFirst = () => {};
    const first = new Promise<void>((done) => (answerFirst = done));
    const run = async (id: number) => {
      if (id === 1) await first;
      if (id === 3) answerFirst();
      return id === 2 ? "failed" : `ok ${id}`;
    };
    expect(await runEach([1, 2, 3], run, (done) => progress.push(done), 2)).toEqual(["ok 1", "failed", "ok 3"]);
    expect(progress).toEqual([1, 2, 3]);
  });

  test("a refusal the server puts in its answer is not reported as done", () => {
    expect(outcomeOf({ status: "completed", items: [{ status: "applied" }] })).toBe("done");
    expect(outcomeOf({ status: "blocked", items: [{ status: "blocked" }] })).toBe("blocked");
    expect(outcomeOf({ status: "pending_review", items: [{ status: "pending_review" }] })).toBe("waiting");
    expect(outcomeOf({ status: "route_departure_blocked" })).toBe("notScanned");
    expect(outcomeOf({ status: "claim_conflict", results: [{ status: "conflict" }] })).toBe("taken");
  });

  test("system numbers are never asked for, and scans take one record", () => {
    const scan = command("routes.scan_load", [{ key: "barcode", required: true }, { key: "ops_session_id" }, { key: "device_id" }]);
    expect(runFields(scan)).toEqual([{ key: "barcode", required: true, category: undefined, kind: "scan" }]);
    expect([runsHere(scan), takesMany(scan)]).toEqual([true, false]);
    expect(runsHere(command("shipments.print_labels"))).toBe(false);
  });

  test("a planned transfer is sent, packed, then scanned out", () => {
    expect(transferStep([])).toBe("send");
    expect(transferStep([{ completed_at: null }])).toBe("pack");
    expect(transferStep([{ completed_at: "2026-12-25T06:00:00Z" }])).toBe("soon");
    expect(transferStep([{ completed_at: "2026-12-25T06:00:00Z" }, { completed_at: null }])).toBe("leave");
  });

  test("a transfer is counted once", () => {
    const count = [{ key: "warehouse_transfers.reconcile_destination" }];
    expect(possibleCommands(count, [{ status: "received", received_shipment_count: 0 }])).toHaveLength(1);
    expect(possibleCommands(count, [{ status: "received", received_shipment_count: 3, missing_shipment_count: 1 }])).toHaveLength(0);
  });
});

describe("times in the organization's time zone", () => {
  test("round trip, including a clock change", () => {
    expect(fromZonedInput("2026-12-27T10:00", "Asia/Riyadh")).toBe("2026-12-27T07:00:00.000Z");
    expect(toZonedInput("2026-12-27T07:00:00Z", "Asia/Riyadh")).toBe("2026-12-27T10:00");
    expect(fromZonedInput("2026-03-29T03:30", "Europe/Berlin")).toBe("2026-03-29T01:30:00.000Z");
    expect(fromZonedInput("", "Asia/Riyadh")).toBeNull();
  });
});

describe("which exception list opens", () => {
  test("honours lane links, but only for a list the person may read", () => {
    expect(firstExceptionList(context(["tasks.read"]))).toBe("dispatch_exception_review");
    expect(firstExceptionList(context(["tasks.read"]), "sla_deadline_alerts")).toBe("sla_deadline_alerts");
    expect(firstExceptionList(context(["baskets.read"]), "sla_deadline_alerts")).toBe("mis_sort_exceptions");
  });

  test("New transfer is offered only with the write permission", () => {
    expect(listOptions(context(["warehouse_transfers.read"]), "warehouse_transfers").main).toBeUndefined();
    expect(listOptions(context(["warehouse_transfers.write"]), "warehouse_transfers").main?.href).toContain("/warehouse_transfers/new?return_to=");
  });
});

describe("assigning", () => {
  const driver = { who: "driver", driver: "d1", vehicle: "", partner: null, notes: "" };

  test("needs write permission, one open route, or stops of one route", () => {
    const all = () => true;
    expect(canAssign("routes", [{ status: "planned" }], all)).toBe(true);
    expect(canAssign("routes", [{ status: "completed" }], all)).toBe(false);
    expect(canAssign("routes", [{ status: "planned" }], () => false)).toBe(false);
    expect(canAssign("route_stops", [{ route_run_id: "a" }, { route_run_id: "b" }], all)).toBe(false);
    expect(canAssign("pickup_waves", [{ status: "planned" }], (key) => key === "fleet.write")).toBe(true);
  });

  test("a route with a driver is reassigned with the same key on a second try", () => {
    const call = assignmentCall("routes", [{ id: "r1", driver_user_id: "old", organization_id: "o" }], driver, "key-1");
    expect(call.args).toMatchObject({ p_action_key: "routes.reassign", p_selection_id: "r1", p_params: { driver_user_id: "d1", vehicle_id: null, idempotency_key: "key-1" } });
  });

  test("a pickup run handed to a partner carries the partner and the reason", () => {
    const row = { route_run_id: "w1", organization_id: "o", pickup_assignment: { assignment_mode: "internal_driver" } };
    expect(pickupOwned(row)).toBe(true);
    expect(assignmentCall("pickup_waves", [row], { ...driver, who: "partner", partner: { value: null, label: "Rig", boxes: 20 }, notes: " ill " }, "k")).toMatchObject({
      rpc: "assign_pickup_wave_v1",
      args: { p_input: { route_run_id: "w1", partner: { partner_name: "Rig", capacity_boxes: 20 }, reassignment_reason: "ill", idempotency_key: "k" } },
    });
  });
});

describe("pickups", () => {
  const form = {
    client: "c", sender: "", branch: "", start: "2026-12-27T10:00", end: "2026-12-27T13:00", boxes: "3", tracking: " T1 ", clientReference: "", carrierReference: "",
    line1: "King Fahd Road", line2: "", building_number: "12", district: "", city: "Riyadh", province: "", postal_code: "", country: "SA", additional_directions: "",
  };

  test("says what is missing in the order of the form", () => {
    expect(pickupProblems(form, false)).toEqual([]);
    expect(pickupProblems({ ...form, client: "", city: " ", end: form.start, boxes: "0" }, false)).toEqual(["client", "city", "end", "boxes"]);
  });

  test("sends local times as instants, empty fields as null and the key", () => {
    expect(pickupInput(form, "o", "Asia/Riyadh", "k")).toMatchObject({
      requested_window_start_at: "2026-12-27T07:00:00.000Z", box_count: 3, tracking_number: "T1", sender_id: null, idempotency_key: "k",
      origin_address: { raw_input: "12, King Fahd Road, Riyadh, SA", line1: "King Fahd Road" },
    });
  });

  test("a run takes the shared branch and the earliest day, never a past one", () => {
    const now = new Date("2026-12-25T09:00:00Z");
    const rows = [{ branch_id: "b", requested_window_start_at: "2026-12-28T07:00:00Z" }, { branch_id: "b", requested_window_start_at: "2026-12-26T22:30:00Z", requested_window_end_at: "2026-12-27T01:30:00Z" }];
    expect(suggestRun(rows, "Asia/Riyadh", now)).toEqual({ branch: "b", date: "2026-12-27", start: "01:30", end: "04:30" });
    expect(suggestRun([{ branch_id: "b", requested_window_start_at: "2026-12-01T07:00:00Z" }, { branch_id: "c" }], "Asia/Riyadh", now)).toEqual({ branch: "", date: "2026-12-25", start: "", end: "" });
  });

  test("a known sender starts with the address of its last pickup", () => {
    const row = (start: string, line1: string) => ({ sender_id: "s", requested_window_start_at: start, origin_line1: line1, origin_city: "Riyadh" });
    const rows = [row("2026-12-01T07:00:00Z", "Old Street"), row("2026-12-20T07:00:00Z", "King Fahd Road")];
    expect(lastAddress(rows, "s")).toMatchObject({ line1: "King Fahd Road", city: "Riyadh", country: "" });
    expect(lastAddress([{ ...rows[1]!, origin_country: "KW" }], "s")).toMatchObject({ country: "KW" });
    expect(lastAddress(rows, "other")).toBeNull();
    expect(lastAddress(rows, "")).toBeNull();
  });

  test("a record read twice is listed once", () => {
    expect(mergeRows([[{ id: 1 }, { id: 2 }], [{ id: 2 }, { id: 3 }]], "id").map((row) => row.id)).toEqual([1, 2, 3]);
  });
});

describe("new transfer", () => {
  const form = { code: "T", from: "a", to: "b", leaves: "", arrives: "" };

  test("reads pasted lists with any separator and drops repeats", () => {
    expect(splitNumbers("A1\nA2, A1;A3،A4  ")).toEqual(["A1", "A2", "A3", "A4"]);
  });

  test("names the first thing to put right", () => {
    expect(transferProblem(form, 1)).toBeNull();
    expect(transferProblem({ ...form, to: "a" }, 1)).toBe("same");
    expect(transferProblem({ ...form, leaves: "2026-12-27T10:00", arrives: "2026-12-27T09:00" }, 1)).toBe("order");
    expect(transferProblem(form, 0)).toBe("shipments");
  });

  test("suggests a readable number in the organization's time", () => {
    expect(suggestCode(new Date("2026-12-25T21:05:00Z"), "Asia/Riyadh", () => 0)).toBe("TRF-20261226-0005-AA");
  });

  test("returns only to an address inside the app", () => {
    expect(safeReturn("/portal/x?y=1", "/f")).toBe("/portal/x?y=1");
    for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", null]) expect(safeReturn(bad, "/f")).toBe("/f");
  });
});
