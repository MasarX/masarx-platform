import {
  fieldopsRouteQuery,
  projectMobileV2TodaySummary,
  selectMobileV2RouteTasks,
  type MobileV2RouteEnvelope,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { planMobileV2RouteLoadScans } from "../../../apps/fieldops/src/mobile-v2-route-departure";
import type { MobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";

// The loader's Load action (#2161): the route comes from the loader's task
// list, which has one parcel task per parcel of each planned route at the
// loader's warehouses (delivery, pickup and transfer alike). Each typed or
// scanned parcel barcode must match a parcel task of that route to build a
// record_scan_event_v1 load scan; tracking numbers never do.
const DELIVERY_ROUTE = "046b311e-33d2-4d07-802f-694d8698a1eb";
const PICKUP_ROUTE = "7f3d1c2a-5b6e-4f70-8a91-b2c3d4e5f607";
const BRANCH = "2e2a95ba-b03f-47e4-81ad-60fa5e9a5cbb";
const CLIENT = "0ea4add3-9d54-4663-b0ea-6670d2589946";
const STOP_1 = "5cc3bf6d-bfc3-46bd-a193-c0aac491271a";
const STOP_2 = "6dd4c07e-c0d4-47ce-b2a4-d1bbd5a2382b";
const PICKUP_STOP = "8e5f6a7b-1c2d-4e3f-9a0b-c1d2e3f4a5b6";
const SHIPMENT_1 = "bc54c170-072d-4ede-b27d-b19f9f35f2aa";
const SHIPMENT_2 = "cd65d281-183e-4fef-c38e-c2a0a046a3bb";
const SHIPMENT_3 = "de76e392-294f-4a0f-8d4f-d3b1b157b4cc";
const DEVICE = "0ee51c33-ab6b-497c-be8d-66deb8040e6a";
const OPS_SESSION = "3777c339-7366-4a7e-9d90-6638aa40bea8";

function parcelTask(
  stop: string,
  shipment: string,
  box: string,
  barcode: string,
  tracking: string,
  routeRunId = DELIVERY_ROUTE,
  stopKind = "delivery",
): MobileV2Task {
  return Object.freeze({
    task_id: `parcel:${stop}:${box}`,
    type: stopKind,
    title: barcode,
    sub: tracking,
    urgency: "today",
    cta: "Scan",
    route: `/mobile/loader-scan?stop=${stop}`,
    eta_iso: "2026-12-08T11:30:00.000Z",
    priority: 50,
    area: null,
    code: barcode,
    action: "load_scan",
    tone: "neutral",
    meta: Object.freeze({
      route_run_id: routeRunId,
      branch_id: BRANCH,
      route_stop_id: stop,
      stop_kind: stopKind,
      shipment_id: shipment,
      client_id: CLIENT,
      shipment_box_id: box,
      parcel_barcode: barcode,
      parcel_status: "pending",
      tracking_number: tracking,
    }),
  });
}

const deliveryParcels = [
  parcelTask(STOP_1, SHIPMENT_1, "a1b2c3d4-0000-4000-8000-000000000001", "MXSYN000001:1", "MXSYN000001"),
  parcelTask(STOP_1, SHIPMENT_1, "a1b2c3d4-0000-4000-8000-000000000002", "MXSYN000001:2", "MXSYN000001"),
  parcelTask(STOP_2, SHIPMENT_2, "a1b2c3d4-0000-4000-8000-000000000003", "MXSYN000002:1", "MXSYN000002"),
];

// A planned pickup route at the same warehouse loads by parcel barcode too.
const pickupParcel = parcelTask(
  PICKUP_STOP,
  SHIPMENT_3,
  "a1b2c3d4-0000-4000-8000-000000000004",
  "MXSYNPICKUP1:1",
  "MXSYNPICKUP1",
  PICKUP_ROUTE,
  "pickup",
);

const loaderTasks = [...deliveryParcels, pickupParcel];

const fallback: MobileV2RouteEnvelope = {
  rows: [],
  totalStops: 0,
  routeId: null,
  routeRunId: null,
  manifestSummary: null,
  today: projectMobileV2TodaySummary([]),
};

async function loaderRoute(tasks: ReadonlyArray<MobileV2Task>): Promise<MobileV2RouteEnvelope> {
  const client = {
    rpc: async () => ({ data: tasks, error: null }),
    schema: () => ({ rpc: async () => ({ data: [], error: null }) }),
  } as unknown as Parameters<typeof fieldopsRouteQuery>[0]["supabase"];
  return fieldopsRouteQuery({ supabase: client, activeRole: "loader" }, { fallback, locale: "en", timeZone: "Asia/Riyadh" })
    .queryFn();
}

describe("loader Load action on a delivery route", () => {
  test("the loader route is the delivery route its parcel tasks belong to", async () => {
    const route = await loaderRoute(loaderTasks);
    expect(route.routeRunId).toBe(DELIVERY_ROUTE);
    expect(route.totalStops).toBe(3);
    expect(selectMobileV2RouteTasks(loaderTasks).stopTasks.map((task) => task.code))
      .toEqual(["MXSYN000001:1", "MXSYN000001:2", "MXSYN000002:1"]);
  });

  test("builds one load scan per parcel barcode with the parcel's stop and shipment", async () => {
    const route = await loaderRoute(loaderTasks);
    const plan = planMobileV2RouteLoadScans({
      tasks: loaderTasks,
      routeRunId: route.routeRunId,
      barcodes: ["MXSYN000001:1", "mxsyn000001:2", "MXSYN000002:1"],
      deviceId: DEVICE,
      activeOpsSessionId: OPS_SESSION,
    });

    expect(plan.kind).toBe("ready");
    if (plan.kind !== "ready") return;
    expect(plan.inputs.map((input) => input.p_scan)).toEqual([
      expect.objectContaining({ route_stop_id: STOP_1, shipment_id: SHIPMENT_1, barcode: "MXSYN000001:1" }),
      expect.objectContaining({ route_stop_id: STOP_1, shipment_id: SHIPMENT_1, barcode: "mxsyn000001:2" }),
      expect.objectContaining({ route_stop_id: STOP_2, shipment_id: SHIPMENT_2, barcode: "MXSYN000002:1" }),
    ]);
    for (const input of plan.inputs) {
      expect(input.p_scan).toMatchObject({
        route_run_id: DELIVERY_ROUTE,
        client_id: CLIENT,
        branch_id: BRANCH,
        scan_type: "load",
        device_id: DEVICE,
        ops_session_id: OPS_SESSION,
      });
    }
  });

  test("blocks the submit when a barcode is not a parcel of the selected route", async () => {
    const route = await loaderRoute(loaderTasks);
    const plan = (barcodes: string[]) => planMobileV2RouteLoadScans({
      tasks: loaderTasks,
      routeRunId: route.routeRunId,
      barcodes,
      deviceId: DEVICE,
      activeOpsSessionId: null,
    });

    expect(plan(["MXSYN000001:1", "MXSYN000001"]).kind).toBe("missing_route_context");
    expect(plan(["MXSYNPICKUP1"]).kind).toBe("missing_route_context");
    expect(plan(["MXSYNPICKUP1:1"]).kind).toBe("missing_route_context");
    expect(plan(["MXSYN000009:1"]).kind).toBe("missing_route_context");
  });

  test("loads pickup routes by parcel barcode, not by tracking number", () => {
    const plan = (barcodes: string[]) => planMobileV2RouteLoadScans({
      tasks: loaderTasks,
      routeRunId: PICKUP_ROUTE,
      barcodes,
      deviceId: null,
      activeOpsSessionId: null,
    });

    expect(plan(["MXSYNPICKUP1:1"])).toEqual({
      kind: "ready",
      inputs: [expect.objectContaining({
        p_scan: expect.objectContaining({
          route_run_id: PICKUP_ROUTE,
          route_stop_id: PICKUP_STOP,
          shipment_id: SHIPMENT_3,
          branch_id: BRANCH,
          barcode: "MXSYNPICKUP1:1",
          scan_type: "load",
        }),
      })],
    });
    expect(plan(["MXSYNPICKUP1"]).kind).toBe("missing_route_context");
    expect(plan(["MXSYN000001:1"]).kind).toBe("missing_route_context");
  });
});
