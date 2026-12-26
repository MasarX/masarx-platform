// field-operations.ts: pickup assignment choices and names, and the answer to a driver's reschedule proposal.
import {
  firstRpcRow,
  liveRpc,
  objectRecord,
  requireLiveResourceReadback,
  RESOURCE_DATA,
  seed,
  sleep,
} from '../data-source';
import { asNonEmptyString } from './shared';

export interface PickupChoice {
  value: string;
  label: string;
  /** Second line of the choice, such as the home branch of a vehicle. */
  sub?: string;
}
export interface PickupAssignmentOptions {
  drivers: PickupChoice[];
  vehicles: PickupChoice[];
  partners: PickupChoice[];
}
export type PickupLabelKind = 'shipment' | 'route';

type Row = Record<string, unknown>;

const CHOICE_LIMIT = 250;
/** pickup_relationship_labels_v1 refuses more ids than this in one call. */
const LABEL_BATCH = 100;

function choices(value: unknown): PickupChoice[] {
  return (Array.isArray(value) ? value : []).flatMap((item) => {
    const row = objectRecord(item);
    const id = asNonEmptyString(row.value);
    return id ? [{ value: id, label: asNonEmptyString(row.label) ?? '' }] : [];
  });
}

function vehicleChoice(row: Row): PickupChoice {
  return {
    value: String(row.vehicle_id),
    label: asNonEmptyString(row.label) ?? '',
    sub: asNonEmptyString(row.branch_name) ?? asNonEmptyString(row.branch_code) ?? undefined,
  };
}

/** Who and what a pickup wave can go to: active drivers and vehicles, and approved partners. */
export async function pickupAssignmentChoices(organizationId: string): Promise<PickupAssignmentOptions> {
  const [options, vehicles] = await Promise.all([
    liveRpc<Row>('pickup_assignment_options_v1', {
      p_organization_id: organizationId,
      p_limit: CHOICE_LIMIT,
    }),
    liveRpc<Row[]>('pickup_vehicle_lookup_v1', { p_organization_id: organizationId, p_limit: CHOICE_LIMIT }),
  ]);
  if (options && vehicles) {
    const record = objectRecord(options.data);
    return {
      drivers: choices(record.drivers),
      vehicles: (vehicles.data ?? []).map(vehicleChoice),
      partners: choices(record.partners),
    };
  }

  await sleep(30);
  const data = RESOURCE_DATA() as Record<string, Row[] | undefined>;
  return {
    drivers: ((seed as Record<string, unknown>).driver_profiles as Row[])
      .filter((row) => row.status === 'active')
      .map((row) => ({ value: String(row.user_id), label: String(row.name) })),
    vehicles: (data.vehicles ?? [])
      .filter((row) => row.status !== 'oos' && row.status !== 'in_maintenance')
      .map((row) => ({ value: String(row.id), label: String(row.plate_number ?? row.plate ?? '') })),
    partners: (data.marketplace_participant_profiles ?? [])
      .filter((row) => row.status === 'approved' && row.compliance_state === 'approved')
      .map((row) => ({ value: String(row.organization_id ?? row.id), label: String(row.display_name) })),
  };
}

/** Names behind the ids of pickup rows, keyed `shipment:<id>` or `route:<id>`. */
export async function pickupRelationshipLabels(
  kind: PickupLabelKind,
  rows: Row[],
): Promise<Record<string, Record<string, string>>> {
  const idKey = kind === 'shipment' ? 'shipment_id' : 'route_run_id';
  const ids = [
    ...new Set(rows.map((row) => asNonEmptyString(row[idKey])).filter((id): id is string => !!id)),
  ];
  const batches = Array.from({ length: Math.ceil(ids.length / LABEL_BATCH) }, (_, index) =>
    ids.slice(index * LABEL_BATCH, (index + 1) * LABEL_BATCH),
  );
  const results = await Promise.all(
    batches.map((batch) =>
      liveRpc<Record<string, Record<string, string>>>('pickup_relationship_labels_v1', {
        p_shipment_ids: kind === 'shipment' ? batch : [],
        p_route_run_ids: kind === 'route' ? batch : [],
      }),
    ),
  );
  if (results.every((result) => result !== null)) {
    return Object.assign({}, ...results.map((result) => result?.data ?? {}));
  }

  const data = RESOURCE_DATA() as Record<string, Row[] | undefined>;
  const same = (value: unknown, id: unknown) => String(value).toLowerCase() === String(id).toLowerCase();
  const nameOf = (resource: string, id: unknown) =>
    asNonEmptyString(
      (data[resource] ?? []).find((row) => id && (same(row.id, id) || same(row.code, id)))?.name,
    );
  return Object.fromEntries(
    rows.map((row) => [
      `${kind}:${row[idKey]}`,
      Object.fromEntries(
        [
          ['client_label', nameOf('clients', row.client_id)],
          ['sender_label', nameOf('senders', row.sender_id)],
          ['branch_label', nameOf('branches', row.branch_id)],
          ['driver_label', nameOf('drivers', row.driver_user_id)],
        ].filter((entry): entry is [string, string] => !!entry[1]),
      ),
    ]),
  );
}

/** Accepts the driver's proposed delivery date: reschedules the shipment and completes the proposal task. */
export async function acceptRouteStopReschedule(taskId: string): Promise<{ slotDate: string }> {
  const live = await liveRpc<Row>('ui_accept_route_stop_reschedule_v1', {
    p_action_key: 'tasks.accept_route_stop_reschedule',
    p_resource_key: 'tasks',
    p_selection_ids: [taskId],
    p_selection_id: taskId,
    p_selection_count: 1,
    p_params: {},
  });
  if (live) {
    const acceptance = objectRecord(firstRpcRow<Row>(live.data)?.acceptance);
    const slotDate = asNonEmptyString(acceptance.slot_date);
    if (!slotDate) throw new Error('ui_accept_route_stop_reschedule_v1 returned no acceptance');
    await requireLiveResourceReadback('tasks', taskId, 'ui_accept_route_stop_reschedule_v1');
    return { slotDate };
  }

  await sleep(60);
  const task = (seed.tasks as Row[]).find((row) => row.id === taskId);
  const slotDate = asNonEmptyString(objectRecord(task?.metadata).proposed_slot_date);
  if (!task || !slotDate) throw new Error('route_stop_reschedule_accept_forbidden');
  task.status = 'completed';
  return { slotDate };
}
