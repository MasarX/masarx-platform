import { parseMobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";

const stopId = "00000000-0000-4000-8000-000000000001";
const delivery = {
  task_id: `stop:${stopId}`,
  type: "delivery",
  title: "FIXTURE-1",
  sub: "standard",
  urgency: "now",
  cta: "Start",
  route: `/mobile/stop/${stopId}`,
  eta_iso: "2026-06-01T10:00:00+00:00",
  priority: 50,
  area: null,
  code: "FIXTURE-1",
  action: "delivery",
  tone: "danger",
  meta: {
    route_run_id: "00000000-0000-4000-8000-000000000002",
    route_run_status: "in_progress",
    route_stop_status: "pending",
    shipment_id: "00000000-0000-4000-8000-000000000003",
    client_id: "00000000-0000-4000-8000-000000000004",
    sequence_order: 1,
    service_level: "standard",
    box_count: 1,
    shipment_status: "pending",
    tracking_number: "FIXTURE-1",
    display_reference: "FIXTURE-1",
    destination_address_id: "00000000-0000-4000-8000-000000000005",
    address_validation_status: "valid",
    geocoding_status: "needs_review",
    closeout: {
      state: "open",
      reason_code: null,
      closed_at: null,
      allowed_actions: [],
    },
  },
};

describe("FieldOps task list detail fields", () => {
  test("parses an assigned stop's window end, short address and display name from task metadata", () => {
    const fields = {
      window_end_at: "2026-06-01T11:00:00+00:00",
      district: "Fixture District",
      street: "Fixture Street",
      customer_name: "Fixture Recipient",
    };
    const task = parseMobileV2Task({
      ...delivery,
      meta: { ...delivery.meta, ...fields },
    });

    expect(task?.eta_iso).toBe(delivery.eta_iso);
    expect(task?.meta).toMatchObject(fields);
    expect(task?.meta.closeout?.state).toBe("open");
  });

  test("preserves task metadata when the optional fields are absent", () => {
    const task = parseMobileV2Task(delivery);

    expect(task?.meta).toMatchObject({
      sequence_order: 1,
      closeout: { state: "open" },
    });
    expect(task?.meta).not.toHaveProperty("window_end_at");
    expect(task?.meta).not.toHaveProperty("district");
    expect(task?.meta).not.toHaveProperty("street");
    expect(task?.meta).not.toHaveProperty("customer_name");
  });

  test("omits malformed fields and trims text", () => {
    const task = parseMobileV2Task({
      ...delivery,
      meta: {
        ...delivery.meta,
        window_end_at: 7,
        district: " ",
        street: null,
        customer_name: " Fixture Recipient ",
      },
    });

    expect(task?.meta).not.toHaveProperty("window_end_at");
    expect(task?.meta).not.toHaveProperty("district");
    expect(task?.meta).not.toHaveProperty("street");
    expect(task?.meta.customer_name).toBe("Fixture Recipient");
  });
});
