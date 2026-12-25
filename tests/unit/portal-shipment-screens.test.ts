import { buildListFilters } from "../../apps/portal/app/_kit/workbench-state";
import {
  countFilters,
  dayPart,
  WORK,
  workFor,
  workPath,
} from "../../apps/portal/app/_home/work";
import {
  latestNote,
  noteOf,
  splitHistory,
} from "../../apps/portal/app/resources/shipments/_parts/shipment-history";
import {
  detailSearch,
  isLate,
  listRead,
  listSearch,
  progressStep,
  shipmentList,
  viewFilters,
} from "../../apps/portal/app/resources/shipments/_parts/shipment-source";

const event = (
  id: string,
  source: string,
  time: string,
  extra: Record<string, unknown> = {},
) => ({
  event_id: id,
  event_source: source,
  event_type: "status_change",
  event_time: time,
  ...extra,
});

describe("Portal shipment address", () => {
  const list =
    "?view=trouble&q=sara&f.status=delivery_failed&sort=status:desc&page=2";

  it("carries the list's view, search, filters, sort and page into a shipment and back", () => {
    const detail = detailSearch(list, "abc");
    expect(new URLSearchParams(detail).get("id")).toBe("abc");
    expect(
      new URLSearchParams(
        listSearch(`${detail}&detail_layout=full`),
      ).toString(),
    ).toBe(new URLSearchParams(list).toString());
    expect(listSearch("?id=abc")).toBe("");
  });

  it("moves to another page when the next shipment is there", () => {
    expect(new URLSearchParams(detailSearch(list, "x", 3)).get("page")).toBe(
      "3",
    );
    expect(new URLSearchParams(detailSearch(list, "x", 1)).has("page")).toBe(
      false,
    );
  });

  it("reads the same rows as the list for the same address", () => {
    expect(listRead(list, "2026-12-25")).toEqual({
      page: 2,
      sort: { key: "status", direction: "desc" },
      filters: buildListFilters({
        view: viewFilters("trouble"),
        picked: { status: ["delivery_failed"] },
        q: "sara",
        searchKeys: shipmentList.searchKeys,
      }),
    });
  });
});

describe("Portal shipment state", () => {
  it("counts a shipment as late only after its last day, while it is still open", () => {
    const row = { status: "in_transit", promised_delivery_date: "2026-12-25" };
    expect(isLate(row, "2026-12-25")).toBe(false);
    expect(isLate(row, "2026-12-26")).toBe(true);
    expect(isLate({ ...row, status: "delivered" }, "2026-12-26")).toBe(false);
    expect(
      isLate(
        { status: "in_transit", promised_delivery_date: null },
        "2026-12-26",
      ),
    ).toBe(false);
  });

  it("draws no progress for a shipment that left the path or has an unknown status", () => {
    expect(
      ["created", "picked_up", "delivery_failed", "delivered"].map(
        progressStep,
      ),
    ).toEqual([0, 1, 2, 3]);
    expect(
      ["cancelled", "lost", "something_new", null].map(progressStep),
    ).toEqual([null, null, null, null]);
  });

  it("separates what happened from what the system recorded and leads with the newest movement", () => {
    const events = [
      event("sms", "outbound_communication", "2026-12-25T10:00:00Z", {
        summary: "comms_sms",
      }),
      event("moved", "shipment_action", "2026-12-24T10:00:00Z", {
        summary: "Nobody was home",
        metadata: { canonical_status: "delivery_failed" },
      }),
      event("paper", "shipment_action", "2026-12-25T09:00:00Z", {
        summary: "administrative",
      }),
      event("engine", "decision_log", "2026-12-25T11:00:00Z"),
    ];
    const { main, system } = splitHistory(events);
    expect(main.map((entry) => entry.event_id)).toEqual([
      "sms",
      "paper",
      "moved",
    ]);
    expect(system.map((entry) => entry.event_id)).toEqual(["engine"]);
    const latest = latestNote(events);
    expect(latest?.event_id).toBe("moved");
    expect(noteOf(latest!)).toBe("Nobody was home");
    expect(noteOf(main[0]!)).toBe("");
  });
});

describe("Portal home work", () => {
  const can =
    (...held: string[]) =>
    (capability: string) =>
      held.includes(capability);

  it("offers only queues the person may read, and staff queues only to staff", () => {
    expect(
      workFor("tenant", can("cod.read", "settlements.read")).map(
        (work) => work.key,
      ),
    ).toEqual(["cash", "settlements"]);
    const keys = (scope: string) =>
      workFor(scope, can("shipments.read", "tasks.read")).map((work) => work.key);
    expect(keys("sender")).toEqual(["late", "requests"]);
    expect(keys("tenant")).toContain("late");
    expect(keys("tenant")).not.toContain("requests");
  });

  it("opens each list on exactly the rows it counted", () => {
    const approvals = WORK.find((work) => work.key === "approvals")!;
    expect(countFilters(approvals, "2026-12-25")).toEqual({
      status: ["pending", "assigned"],
    });
    expect(workPath(approvals)).toBe(
      "/workflows/queue?f.status=pending,assigned",
    );
    expect(
      countFilters(WORK.find((work) => work.key === "changes")!, "2026-12-25"),
    ).toEqual({ status: "open" });
    const late = WORK.find((work) => work.key === "late")!;
    expect(countFilters(late, "2026-12-25")).toEqual(
      listRead(workPath(late).split("?")[1]!, "2026-12-25").filters,
    );
    expect(JSON.stringify(countFilters(late, "2026-12-25"))).not.toMatch(
      /delivered|cancelled|return_to_origin/,
    );
  });

  it("greets by the hour in the organization's time zone", () => {
    expect(dayPart(new Date("2026-12-25T22:30:00Z"), "Asia/Riyadh")).toBe(
      "evening",
    );
    expect(dayPart(new Date("2026-12-25T22:30:00Z"), "Asia/Tokyo")).toBe(
      "morning",
    );
    expect(dayPart(new Date("2026-12-25T10:00:00Z"), "Asia/Riyadh")).toBe(
      "afternoon",
    );
  });
});
