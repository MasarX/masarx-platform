// dispatch-model.ts — Dispatch row contracts and pure helpers shared by the desktop panes and the phone board.
import type { ChipKind } from '@/components/Chip';
import type { RouteStopMapTileProvider } from '@/components/RouteStopMap';
import { getLookups, lookupRow, type RouteRunAssignTarget, type RouteStopReassignTarget } from '@/lib/api';
import { englishT, englishTCount, fill, type FmtList, type Translate, type useI18n } from '@/lib/i18n';
import { formatRunDisplayId } from '@/lib/run-display-id';

// W14-1 (OPERATIONS schema-drift cascade closeout) — RouteRunRow + RouteStopRow
// now mirror the canonical `public.route_runs` and `public.route_stops`
// columns exactly (no FE-invented fields). Backend SSOT:
//   • public.route_runs   · supabase/migrations/202601231130_route_runs_foundation_v1.sql:70-99
//   • public.route_stops  · supabase/migrations/202601231130_route_runs_foundation_v1.sql:192-219
//
// Per __audit__/SCHEMA-DRIFT/OPERATIONS.md §2-§3, the FE previously aliased:
//   - run_id (REMOVE; canonical PK is `id`)
//   - driver / vehicle (RENAME → driver_user_id / vehicle_id; the latter are uuid FKs)
//   - stops / completed (REMOVE; computed by counting route_stops)
//   - sla / eta / partner / risk / risk_note / cod_total (REMOVE; fictional)
//   - recipient_name / district / cod_amount (REMOVE; resolve via shipments / addresses)
//   - sla_tone / status / conflict / tags (REMOVE; computed/fictional)
//   - window_start / window_end (RENAME → planned_window_*_at)
//
// Display values that previously came from these aliases now derive via:
//   - Driver display name → `drivers` resource lookup keyed by driver_user_id.
//   - Vehicle plate display → `vehicles` resource lookup keyed by vehicle_id.
//   - Partner status → `route_run_assignments.assignment_mode === 'partner_fleet'`
//     (canonical assignment SSOT, already wired via runAssignQuery).
//   - Stop counts → useMemo aggregation over route_stops (per route_run_id).
//   - COD float → useMemo aggregation over shipments table joined by stop.shipment_id.
//   - Risk / risk_note → derived from the active route_run_assignment_events
//     ledger (cancelled / handoff transitions surface a tone) and not part of
//     the run row contract anymore.
export interface RouteRunRow extends Record<string, unknown> {
  id: string;
  organization_id?: string;
  branch_id?: string | null;
  driver_user_id?: string | null;
  vehicle_id?: string | null;
  status: string;
  planned_date?: string | null;
  planned_start_at?: string | null;
  planned_end_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  metadata?: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
}

export interface RouteStopReadbackState {
  state: string;
  reason_code: string | null;
  closed_at: string | null;
}

export interface RouteStopParcelReadbackState extends RouteStopReadbackState {
  id: string;
  hold_id?: string | null;
  hold_status?: string | null;
}

export interface RouteStopRow extends Record<string, unknown> {
  id: string;
  organization_id?: string;
  route_run_id: string;
  client_id?: string;
  shipment_id: string;
  stop_kind?: string;
  sequence_order: number;
  planned_window_start_at?: string | null;
  planned_window_end_at?: string | null;
  load_scan_count?: number | string | null;
  load_scan_status?: string | null;
  last_load_scanned_at?: string | null;
  metadata?: Record<string, unknown> & {
    closeout?: RouteStopReadbackState & { allowed_actions: readonly string[] };
    parcel_states?: ReadonlyArray<RouteStopParcelReadbackState>;
  };
  created_at?: string;
  updated_at?: string;
}

// OPERATIONS REAUDIT D4 (W9-4) — three new row contracts mirror the canonical
// table shape exactly (no FE-invented fields). Backend SSOT:
//   • public.route_run_assignments         · 202604061430:49
//   • public.route_run_assignment_events   · 202604061430:173
//   • public.route_stop_reassignment_events · 202604101715:274
export interface RouteRunAssignmentRow extends Record<string, unknown> {
  id: string;
  route_run_id: string;
  assignment_status: string;
  assignment_mode: string;
  driver_user_id: string | null;
  vehicle_id: string | null;
  partner: { partner_id?: string | null; partner_name?: string | null } | null;
  assignment_version: number;
  assigned_at: string;
  responded_by_user_id?: string | null;
  acknowledged_at?: string | null;
  accepted_at?: string | null;
  refused_at?: string | null;
  refusal_reason?: string | null;
  response_notes?: string | null;
  response_metadata?: Record<string, unknown>;
}
export interface RouteRunAssignmentEventRow extends Record<string, unknown> {
  id: string;
  route_run_id: string;
  assignment_version: number;
  event_type: string;
  from_status: string | null;
  to_status: string;
  assignment_mode: string;
  actor_user_id: string | null;
  notes: string | null;
  created_at: string;
}
export interface ScanOutGateSnapshot {
  runId: string;
  status: 'clear' | 'blocked';
  expected: number;
  scanned: number;
  discrepancies: string[];
  checkedAt: string;
  fingerprint: string;
}

export interface DispatchRefreshSnapshot {
  runs: RouteRunRow[];
  stops: RouteStopRow[];
  runDirectory: RouteRunDirectoryRow[];
  runAssignments: RouteRunAssignmentRow[];
  runAssignmentEvents: RouteRunAssignmentEventRow[];
  activeRouteStopTasks: RouteStopTaskRow[];
}

export function routeStopLoadScanStatus(
  stop: Pick<RouteStopRow, 'load_scan_count' | 'load_scan_status' | 'last_load_scanned_at'>,
  t: Translate = englishT,
  tCount: ReturnType<typeof useI18n>['tCount'] = (path, count) => fill(t(`${path}.other`), { count }),
): { label: string; tone: ChipKind; scannedAt: string | null } {
  const count = Number(stop.load_scan_count ?? 0);
  const rawStatus = String(stop.load_scan_status ?? '')
    .trim()
    .toLowerCase();
  // The caller formats the instant in the app locale.
  const last = stop.last_load_scanned_at ?? null;

  if (rawStatus.includes('duplicate')) {
    return {
      label: count > 1 ? tCount('dispatch.loadScan.duplicateCount', count) : t('dispatch.loadScan.duplicate'),
      tone: 'warn',
      scannedAt: last,
    };
  }
  if (rawStatus.includes('scanned') || rawStatus.includes('clear') || count > 0) {
    return {
      label: count > 1 ? tCount('dispatch.loadScan.scannedCount', count) : t('dispatch.loadScan.scanned'),
      tone: 'good',
      scannedAt: last,
    };
  }
  if (rawStatus.includes('unexpected')) {
    return { label: t('dispatch.loadScan.unexpected'), tone: 'danger', scannedAt: last };
  }
  return { label: t('dispatch.loadScan.missing'), tone: 'neutral', scannedAt: null };
}

export function routeStopDeliveryOption(
  stop: Pick<RouteStopRow, 'metadata'>,
  t: (path: string, fallback?: string) => string,
): { label: string; tone: ChipKind; instruction: string | null } | null {
  const option = objectRecord(stop.metadata?.recipient_delivery_option);
  if (option?.option === 'branch_pickup') {
    return { label: t('deliveryOption.branchPickup', 'Branch pickup'), tone: 'warn', instruction: null };
  }
  if (option?.option !== 'safe_place') return null;
  const place = nonBlankText(option.place) ?? 'other';
  return {
    label: t('deliveryOption.safePlace', 'Safe place: {place}').replace(
      '{place}',
      t(`deliveryOption.place.${place}`, place),
    ),
    tone: 'info',
    instruction: place === 'other' ? (nonBlankText(option.instruction) ?? null) : null,
  };
}

export function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function routeStopCloseoutActionMatches(row: Record<string, unknown>, stopId: string): boolean {
  const actionData = objectRecord(row.action_data);
  const metadata = objectRecord(row.metadata) ?? actionData;
  const taskPayload = objectRecord(row.task_event_payload);
  const deliveryCompletion =
    objectRecord(row.delivery_completion) ??
    objectRecord(row.route_stop_completion) ??
    objectRecord(actionData?.delivery_completion) ??
    objectRecord(actionData?.route_stop_completion) ??
    objectRecord(metadata?.delivery_completion) ??
    objectRecord(metadata?.route_stop_completion) ??
    objectRecord(taskPayload?.delivery_completion) ??
    objectRecord(taskPayload?.route_stop_completion) ??
    objectRecord(taskPayload?.delivery_attempt);
  const routeStopId =
    String(row.route_stop_id ?? '').trim() ||
    String(deliveryCompletion?.route_stop_id ?? '').trim() ||
    String(actionData?.route_stop_id ?? '').trim() ||
    String(taskPayload?.route_stop_id ?? '').trim();
  return routeStopId === stopId && Boolean(deliveryCompletion);
}

export function booleanValue(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return null;
}

export function numberValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function routeStopPodProofRequirements(
  policyValue: unknown,
  t: Translate = englishT,
  tCount: ReturnType<typeof useI18n>['tCount'] = englishTCount,
): {
  photoRequired: boolean;
  signatureRequired: boolean;
  otpRequired: boolean;
  identityRequired: boolean;
  minArtifactCount: number;
  label: string;
} {
  const policy = objectRecord(policyValue);
  const requirements = objectRecord(objectRecord(policy?.requirements)?.completed);
  const photoRequired = booleanValue(requirements?.photo_required ?? requirements?.photo) ?? false;
  const signatureRequired =
    booleanValue(requirements?.signature_required ?? requirements?.signature) ?? false;
  const otpRequired = booleanValue(requirements?.otp_required ?? requirements?.otp) ?? false;
  const identityRequired = booleanValue(requirements?.identity_confirmation_required) ?? false;
  const minArtifactCount = numberValue(requirements?.min_artifact_count);
  const labels = [
    photoRequired ? t('dispatch.pod.photo') : null,
    signatureRequired ? t('dispatch.pod.signature') : null,
    otpRequired ? t('dispatch.pod.otp') : null,
    identityRequired ? t('dispatch.pod.identity') : null,
    minArtifactCount > 0 ? tCount('dispatch.pod.artifactCount', minArtifactCount) : null,
  ].filter(Boolean);
  return {
    photoRequired,
    signatureRequired,
    otpRequired,
    identityRequired,
    minArtifactCount,
    label: labels.length
      ? fill(t('dispatch.pod.requires'), { list: labels.join(t('dispatch.listSeparator')) })
      : t('dispatch.pod.none'),
  };
}

export interface RouteStopReassignEventRow extends Record<string, unknown> {
  id: string;
  route_stop_id: string;
  shipment_id: string;
  source_route_run_id: string;
  target_route_run_id: string;
  event_type: string;
  actor_user_id: string | null;
  notes: string | null;
  created_at: string;
}

// W24 — Paired projection view `public.v_route_run_directory`
// (supabase/migrations/202604302240_v_route_run_directory.sql). Read-only
// canonical SSOT for the FE-shaped derived projections (run_display_id,
// branch_label / branch_code / branch_type, driver_label, vehicle_label,
// stop_count + cod_total derived counters, assignment_status /
// assignment_mode / assignment_version / partner_name / is_partner_run
// from the active route_run_assignments row). The base `RouteRunRow` row
// interface keeps canonical SSOT columns; this directory enriches the
// surface through `useResourceList<RouteRunDirectoryRow>('route_run_directory')`
// so production cutover is a single getSupabaseClient() branch flip — the
// in-memory aggregations below remain a graceful fallback when the
// projection query has not resolved yet.
export interface RouteRunDirectoryRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  branch_id?: string | null;
  driver_user_id?: string | null;
  vehicle_id?: string | null;
  status?: string | null;
  planned_date?: string | null;
  planned_start_at?: string | null;
  planned_end_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  metadata?: Record<string, unknown> | null;
  created_at?: string | null;
  updated_at?: string | null;
  run_display_id?: string | null;
  branch_label?: string | null;
  branch_code?: string | null;
  branch_type?: string | null;
  driver_label?: string | null;
  vehicle_label?: string | null;
  stop_count?: number;
  /** Stops scanned onto the run. Missing or null when the reader cannot see the run's stops. */
  loaded_stop_count?: number | null;
  /** Stops with a result. Missing or null when the reader cannot see the run's stops. */
  closed_stop_count?: number | null;
  cod_total?: number;
  assignment_id?: string | null;
  assignment_status?: string | null;
  assignment_mode?: string | null;
  assignment_version?: number | null;
  assignment_assigned_at?: string | null;
  assignment_driver_user_id?: string | null;
  assignment_vehicle_id?: string | null;
  partner_payload?: Record<string, unknown> | null;
  partner_name?: string | null;
  is_partner_run?: boolean;
}

export function dispatchRunDriverLabel(
  directory: RouteRunDirectoryRow | undefined,
  run: Pick<RouteRunRow, 'driver_user_id'> | undefined,
  driverDisplayName: (id: string | null | undefined) => string,
): string {
  const directoryLabel = String(directory?.driver_label ?? '').trim();
  if (directoryLabel) return directoryLabel;
  return driverDisplayName(
    run?.driver_user_id ?? directory?.driver_user_id ?? directory?.assignment_driver_user_id ?? null,
  );
}

export function nonBlankText(value: unknown): string | undefined {
  const text = String(value ?? '').trim();
  return text || undefined;
}

export const ALTERNATE_CAPACITY_ASSIGNMENT_MODE = 'alternate_capacity_pool';

export interface RouteRunAlternateCapacityRequest {
  demandClass?: string;
  marketplaceRequestId: string;
}

export function routeRunAlternateCapacityRequest(
  run: Pick<RouteRunRow, 'metadata'> | null | undefined,
): RouteRunAlternateCapacityRequest | null {
  const metadata = run?.metadata;
  const alternateCapacity = metadata && typeof metadata === 'object' ? metadata.alternate_capacity : null;
  if (!alternateCapacity || typeof alternateCapacity !== 'object') return null;
  const raw = alternateCapacity as Record<string, unknown>;
  const marketplaceRequestId = nonBlankText(raw.marketplace_request_id);
  if (!marketplaceRequestId) return null;
  return {
    marketplaceRequestId,
    demandClass: nonBlankText(raw.demand_class),
  };
}

export function routeRunAssignmentModeIsPartner(mode: unknown): boolean {
  const normalized = nonBlankText(mode);
  return normalized ? lookupRow('route_assignment_mode', normalized)?.metadata?.is_partner === true : false;
}

export type RouteAssignmentResponseAction =
  'route_runs.acknowledge_assignment' | 'route_runs.accept_assignment' | 'route_runs.refuse_assignment';

export function routeAssignmentResponseActionLabel(
  action: RouteAssignmentResponseAction,
  t: Translate = englishT,
): string {
  switch (action) {
    case 'route_runs.acknowledge_assignment':
      return t('dispatch.responseAction.acknowledge');
    case 'route_runs.accept_assignment':
      return t('dispatch.responseAction.accept');
    case 'route_runs.refuse_assignment':
      return t('dispatch.responseAction.refuse');
    default:
      return action;
  }
}

export function routeAssignmentExpectedStatus(action: RouteAssignmentResponseAction): string {
  switch (action) {
    case 'route_runs.acknowledge_assignment':
      return 'acknowledged';
    case 'route_runs.accept_assignment':
      return 'accepted';
    case 'route_runs.refuse_assignment':
      return 'refused';
    default:
      return 'assigned';
  }
}

export function routeAssignmentResponseActions(
  status: string | null | undefined,
): RouteAssignmentResponseAction[] {
  const normalized = String(status ?? '').toLowerCase();
  if (normalized === 'assigned') {
    return ['route_runs.acknowledge_assignment', 'route_runs.refuse_assignment'];
  }
  if (normalized === 'acknowledged') {
    return ['route_runs.accept_assignment', 'route_runs.refuse_assignment'];
  }
  return [];
}

export function routeRunAssignmentResponseIsVisibleInDispatch(
  runId: string,
  expectedStatus: string,
  assignments: Array<Pick<RouteRunAssignmentRow, 'route_run_id' | 'assignment_status'>>,
  events: Array<Pick<RouteRunAssignmentEventRow, 'route_run_id' | 'to_status' | 'event_type'>>,
): boolean {
  const normalized = expectedStatus.toLowerCase();
  return (
    assignments.some(
      (assignment) =>
        assignment.route_run_id === runId &&
        String(assignment.assignment_status ?? '').toLowerCase() === normalized,
    ) &&
    events.some(
      (event) =>
        event.route_run_id === runId &&
        (String(event.to_status ?? '').toLowerCase() === normalized ||
          String(event.event_type ?? '').toLowerCase() === normalized),
    )
  );
}

export function routeStopReassignOwnerTargetForRun(
  run: Pick<RouteRunRow, 'driver_user_id' | 'vehicle_id'> | null | undefined,
  assignment?: Pick<
    RouteRunAssignmentRow,
    'assignment_mode' | 'driver_user_id' | 'vehicle_id' | 'partner'
  > | null,
  directory?: Pick<
    RouteRunDirectoryRow,
    | 'assignment_mode'
    | 'assignment_driver_user_id'
    | 'assignment_vehicle_id'
    | 'driver_user_id'
    | 'vehicle_id'
    | 'partner_payload'
    | 'partner_name'
  > | null,
): RouteStopReassignTarget | null {
  const partnerPayload =
    assignment?.partner && typeof assignment.partner === 'object'
      ? assignment.partner
      : directory?.partner_payload && typeof directory.partner_payload === 'object'
        ? directory.partner_payload
        : null;
  const assignmentMode = nonBlankText(assignment?.assignment_mode ?? directory?.assignment_mode);
  const partnerByLookup = routeRunAssignmentModeIsPartner(assignmentMode);
  const partnerId = nonBlankText(partnerPayload?.partner_id);
  const partnerName = nonBlankText(partnerPayload?.partner_name ?? directory?.partner_name);
  if (partnerByLookup || partnerId || partnerName) {
    const partnerTarget: RouteStopReassignTarget = {};
    if (partnerId) partnerTarget.partner_id = partnerId;
    if (partnerName) partnerTarget.partner_name = partnerName;
    return partnerTarget.partner_id || partnerTarget.partner_name ? partnerTarget : null;
  }

  const driverId = nonBlankText(
    assignment?.driver_user_id ??
      directory?.assignment_driver_user_id ??
      run?.driver_user_id ??
      directory?.driver_user_id,
  );
  if (!driverId) return null;
  const driverTarget: RouteStopReassignTarget = { driver_user_id: driverId };
  const vehicleId = nonBlankText(
    assignment?.vehicle_id ?? directory?.assignment_vehicle_id ?? run?.vehicle_id ?? directory?.vehicle_id,
  );
  if (vehicleId) driverTarget.vehicle_id = vehicleId;
  return driverTarget;
}

export function routeStopReassignResultTargetRunId(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as Record<string, unknown>;
  const direct = nonBlankText(record.target_route_run_id);
  if (direct) return direct;
  const items = Array.isArray(record.items) ? record.items : [];
  const first = items[0];
  if (!first || typeof first !== 'object') return null;
  return nonBlankText((first as Record<string, unknown>).target_route_run_id) ?? null;
}

// W14-1 — sibling resource row shapes used for FE-side projection joins. Keep
// these `Record<string, unknown>`-extensions narrow: they only declare the
// fields we read here, so they tolerate the canonical column expansion.
export interface DriverLookupRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  name?: string;
  driver_code?: string | null;
  phone?: string | null;
  user_email?: string | null;
  status?: string | null;
  vehicle_id?: string;
}
export interface VehicleLookupRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  plate?: string;
  plate_number?: string | null;
  code?: string;
  status?: string | null;
  vehicle_type_label?: string | null;
  type_name?: string | null;
}
export interface ShipmentCodLookupRow extends Record<string, unknown> {
  id: string;
  tracking_number?: string | null;
  status?: string | null;
  service_type?: string | null;
  destination_address_id?: string | null;
  address_id?: string | null;
  recipient_address_id?: string | null;
  cod_amount?: number | null;
  cod_currency?: string | null;
}

export function shipmentAddressIdForDispatchMap(shipment: ShipmentCodLookupRow | undefined): string | null {
  return (
    nonBlankText(shipment?.destination_address_id) ??
    nonBlankText(shipment?.address_id) ??
    nonBlankText(shipment?.recipient_address_id) ??
    null
  );
}

export interface ShipmentContactLookupRow extends Record<string, unknown> {
  id: string;
  recipient_label?: string | null;
  destination_city?: string | null;
}

export interface BasketLookupRow extends Record<string, unknown> {
  id: string;
  organization_id?: string | null;
  basket_type?: string | null;
  state?: string | null;
  current_count?: number | string | null;
  capacity_count?: number | string | null;
  barcode?: string | null;
  code?: string | null;
  label?: string | null;
}
export interface BasketItemLookupRow extends Record<string, unknown> {
  id: string;
  basket_id: string;
  shipment_id: string;
  removed_at?: string | null;
}
export interface RouteStopTaskRow extends Record<string, unknown> {
  id: string;
  task_id?: string;
  task_type?: string;
  task_type_key?: string;
  resource_type?: string;
  resource_id?: string;
  shipment_id?: string;
  status?: string;
  status_reason?: string | null;
  created_at?: string | null;
  metadata?: Record<string, unknown>;
}

export function isDriverAssignableToRouteRun(
  driver: { organization_id?: string | null; status?: string | null },
  run: { organization_id?: string | null } | null | undefined,
  activeTenantId?: string | null,
): boolean {
  const targetOrgId = run?.organization_id ?? activeTenantId ?? null;
  if (targetOrgId && driver.organization_id && driver.organization_id !== targetOrgId) return false;
  const status = String(driver.status ?? 'active')
    .trim()
    .toLowerCase();
  return status === 'active';
}

export function routeRunAssignTargetForDriver(
  driver: { id: string; vehicle_id?: string | null },
  activeTenantId?: string | null,
): RouteRunAssignTarget {
  const target: RouteRunAssignTarget = { driver_user_id: driver.id };
  const organizationId = nonBlankText(activeTenantId);
  const vehicleId = nonBlankText(driver.vehicle_id);
  if (organizationId) target.organization_id = organizationId;
  if (vehicleId) target.vehicle_id = vehicleId;
  return target;
}

export function routeRunDispatchGateFingerprint(
  run: Pick<RouteRunRow, 'id' | 'driver_user_id' | 'vehicle_id'>,
  assignment:
    | Pick<
        RouteRunAssignmentRow,
        'assignment_status' | 'assignment_version' | 'driver_user_id' | 'vehicle_id'
      >
    | null
    | undefined,
  stopFingerprint: string,
): string {
  return [
    run.id,
    run.driver_user_id ?? '',
    run.vehicle_id ?? '',
    stopFingerprint,
    assignment?.assignment_status ?? '',
    assignment?.assignment_version ?? '',
    assignment?.driver_user_id ?? '',
    assignment?.vehicle_id ?? '',
  ].join('::');
}

export function routeRunStopFingerprint(
  stops: Array<Pick<RouteStopRow, 'id' | 'sequence_order' | 'shipment_id'>>,
): string {
  return stops
    .map((s) => `${s.id}:${s.sequence_order}:${s.shipment_id}`)
    .sort()
    .join('|');
}

export function isRouteStopExecuteTask(task: RouteStopTaskRow): boolean {
  return (
    (task.task_type ?? task.task_type_key) === 'route_stop_execute' && task.resource_type === 'route_stop'
  );
}

export function routeRunAssignmentIsVisibleInDispatch(
  runId: string,
  stopIds: string[],
  assignments: Array<Pick<RouteRunAssignmentRow, 'route_run_id' | 'assignment_status'>>,
  tasks: Array<Pick<RouteStopTaskRow, 'task_type' | 'task_type_key' | 'resource_type' | 'resource_id'>>,
): boolean {
  const hasActiveAssignment = assignments.some(
    (assignment) =>
      assignment.route_run_id === runId &&
      !['cancelled', 'canceled', 'completed'].includes(
        String(assignment.assignment_status ?? '').toLowerCase(),
      ),
  );
  if (!hasActiveAssignment) return false;
  if (stopIds.length === 0) return true;
  const executableStopIds = new Set(
    tasks
      .filter(
        (task) =>
          (task.task_type ?? task.task_type_key) === 'route_stop_execute' &&
          task.resource_type === 'route_stop' &&
          typeof task.resource_id === 'string',
      )
      .map((task) => task.resource_id as string),
  );
  return stopIds.every((stopId) => executableStopIds.has(stopId));
}

export function fieldopsReassignRequestsForRun(runId: string, tasks: RouteStopTaskRow[]): RouteStopTaskRow[] {
  return tasks
    .filter((task) => {
      const metadata = objectRecord(task.metadata) ?? {};
      const taskType = task.task_type ?? task.task_type_key;
      const status = String(task.status ?? '').toLowerCase();
      if (taskType !== 'dispatch_exception_review') return false;
      if (task.resource_type !== 'route_stop') return false;
      if (status === 'completed' || status === 'canceled' || status === 'cancelled') return false;
      if (
        booleanValue(metadata.mobile_v2_reassign_request) !== true &&
        nonBlankText(metadata.fieldops_reassignment_request_id) === undefined
      )
        return false;
      return (
        nonBlankText(metadata.source_route_run_id) === runId || nonBlankText(metadata.route_run_id) === runId
      );
    })
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
}

export function routeRunAlternateCapacityIsVisibleInDispatch(
  runId: string,
  assignments: Array<
    Pick<RouteRunAssignmentRow, 'route_run_id' | 'assignment_status' | 'assignment_mode' | 'partner'>
  >,
  directoryRows: Array<
    Pick<
      RouteRunDirectoryRow,
      'id' | 'assignment_mode' | 'partner_name' | 'is_partner_run' | 'partner_payload'
    >
  >,
): boolean {
  const assignment = assignments.find(
    (row) =>
      row.route_run_id === runId &&
      row.assignment_mode === ALTERNATE_CAPACITY_ASSIGNMENT_MODE &&
      !['cancelled', 'canceled', 'completed', 'refused'].includes(
        String(row.assignment_status ?? '').toLowerCase(),
      ),
  );
  if (!assignment) return false;
  const assignmentPartner =
    assignment.partner && typeof assignment.partner === 'object'
      ? (assignment.partner as Record<string, unknown>)
      : null;
  const directory = directoryRows.find((row) => row.id === runId);
  const directoryPartner =
    directory?.partner_payload && typeof directory.partner_payload === 'object'
      ? (directory.partner_payload as Record<string, unknown>)
      : null;
  return (
    directory?.assignment_mode === ALTERNATE_CAPACITY_ASSIGNMENT_MODE &&
    (directory.is_partner_run === true || routeRunAssignmentModeIsPartner(directory.assignment_mode)) &&
    Boolean(
      nonBlankText(directory.partner_name) ||
      nonBlankText(directoryPartner?.partner_name) ||
      nonBlankText(directoryPartner?.partner_id) ||
      nonBlankText(assignmentPartner?.partner_name) ||
      nonBlankText(assignmentPartner?.partner_id),
    )
  );
}

export function routeRunDepartureConfirmedAt(
  run: Pick<RouteRunRow, 'metadata'> | null | undefined,
): string | null {
  const departure = run?.metadata?.route_departure;
  if (!departure || typeof departure !== 'object' || Array.isArray(departure)) return null;
  const confirmedAt = (departure as Record<string, unknown>).confirmed_at;
  return typeof confirmedAt === 'string' && confirmedAt.trim() ? confirmedAt : null;
}

export interface MapPolicyValue {
  tile_provider?: RouteStopMapTileProvider;
  default_viewport?: {
    minLat: number;
    maxLat: number;
    minLng: number;
    maxLng: number;
  };
}

// W54-C closure — strict no-fallback chip resolution. The helpers no
// longer swallow a missing canonical row with a neutral default; they
// surface `(missing)` markers directly so consumers render `danger`-toned
// chips and operators see the gap. Mirrors AGENTS.md §2 (ZERO HARDCODING)
// + §4 (SSOT) and aligns with the `lookupRow`-based pattern across
// W54-A/B/D/E surfaces.
export function statusLabel(category: string, value: unknown): string {
  const r = lookupRow(category, String(value)) as { label?: string } | null;
  return r?.label ?? `${category}/${String(value)} (missing)`;
}
export function statusTone(category: string, value: unknown): string {
  const r = lookupRow(category, String(value)) as { tone?: string } | null;
  // Missing canonical row → 'danger' so the consumer chip surfaces the
  // gap loudly; downstream chip rendering also injects the (missing)
  // marker via statusLabel.
  return r?.tone ?? 'danger';
}

export function taskActionNextStatus(kind: string): string {
  const row = lookupRow('task_action_kind', kind) as {
    next_status?: string;
    metadata?: { next_status?: string };
  } | null;
  return row?.next_status ?? row?.metadata?.next_status ?? '';
}

export interface LookupOptionWithMetadata {
  value: string;
  label: string;
  metadata?: Record<string, unknown>;
}

export function sortedLookupOptions(category: string): LookupOptionWithMetadata[] {
  return getLookups(category)
    .slice()
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0))
    .map((row) => ({ value: row.value, label: row.label, metadata: row.metadata }));
}

export function defaultLookupValue(category: string): string {
  const rows = getLookups(category)
    .slice()
    .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
  return rows.find((row) => row.is_default)?.value ?? rows[0]?.value ?? '';
}

export function parseBoxNumbers(raw: string): number[] | undefined {
  const tokens = raw
    .split(/[,\s]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  if (!tokens.length) return undefined;
  return tokens.map((token) => {
    const n = Number(token);
    if (!Number.isInteger(n) || n <= 0) throw new Error('Delivered box numbers must be positive integers');
    return n;
  });
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function cleanOptionalText(raw: string | null | undefined): string | null {
  const value = String(raw ?? '').trim();
  return value ? value : null;
}

export function sanitizeLast4(raw: string | null | undefined): string | null {
  const value = String(raw ?? '')
    .replace(/[^0-9A-Za-z]/g, '')
    .toUpperCase();
  return value ? value.slice(-4) : null;
}

export function parseOptionalUuid(raw: string | null | undefined, label: string): string | null {
  const value = cleanOptionalText(raw);
  if (!value) return null;
  if (!UUID_PATTERN.test(value)) throw new Error(`${label} must be a valid UUID`);
  return value.toLowerCase();
}

export function parseProofGeostamp(
  latitudeRaw: string | null | undefined,
  longitudeRaw: string | null | undefined,
  accuracyRaw?: string | null,
): Record<string, number> | null {
  const latitudeText = cleanOptionalText(latitudeRaw);
  const longitudeText = cleanOptionalText(longitudeRaw);
  const accuracyText = cleanOptionalText(accuracyRaw);
  if (!latitudeText && !longitudeText && !accuracyText) return null;
  if (!latitudeText || !longitudeText) throw new Error('Proof geostamp requires both latitude and longitude');
  const latitude = Number(latitudeText);
  const longitude = Number(longitudeText);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error('Proof latitude must be between -90 and 90');
  }
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error('Proof longitude must be between -180 and 180');
  }
  const geostamp: Record<string, number> = { latitude, longitude };
  if (accuracyText) {
    const accuracyM = Number(accuracyText);
    if (!Number.isFinite(accuracyM) || accuracyM < 0) {
      throw new Error('Proof accuracy must be a non-negative number');
    }
    geostamp.accuracy_m = accuracyM;
  }
  return geostamp;
}

export function paymentDiscrepancyKind(outcome: string, variance: number): string {
  if (outcome === 'refused') return 'refused';
  if (variance > 0) return 'shortfall';
  if (variance < 0) return 'over_collection';
  return 'matched';
}

export function routeStopCodPreview(
  expectedCod: number | null | undefined,
  currency: string | null | undefined,
  paymentOutcome?: string,
  paymentAmount?: string,
  receiptContext?: string,
  t: Translate = englishT,
): {
  label: string;
  tone: ChipKind;
  varianceAmount: number;
  discrepancyKind: string;
  hasDiscrepancy: boolean;
} {
  const expected = Number(expectedCod ?? 0);
  const iso = String(currency ?? '').trim() || 'COD'; // i18n-literal-ok: currency code placeholder
  if (!Number.isFinite(expected) || expected <= 0) {
    return {
      label: t('dispatch.cod.none'),
      tone: 'neutral',
      varianceAmount: 0,
      discrepancyKind: 'not_required',
      hasDiscrepancy: false,
    };
  }
  const outcome = cleanOptionalText(paymentOutcome);
  const amountText = cleanOptionalText(paymentAmount);
  const collected = outcome === 'collected' && amountText ? Number(amountText) : 0;
  const varianceAmount = expected - (Number.isFinite(collected) ? collected : 0);
  const discrepancyKind = outcome ? paymentDiscrepancyKind(outcome, varianceAmount) : 'pending';
  const hasDiscrepancy = outcome === 'refused' || varianceAmount !== 0;
  if (!outcome) {
    return {
      label: fill(t('dispatch.cod.selectOutcome'), { iso, amount: expected }),
      tone: 'warn',
      varianceAmount: expected,
      discrepancyKind,
      hasDiscrepancy: true,
    };
  }
  if (outcome === 'refused') {
    return {
      label: fill(t('dispatch.cod.refused'), { iso, amount: expected }),
      tone: 'danger',
      varianceAmount: expected,
      discrepancyKind,
      hasDiscrepancy: true,
    };
  }
  if (!amountText) {
    return {
      label: fill(t('dispatch.cod.enterAmount'), { iso, amount: expected }),
      tone: 'warn',
      varianceAmount: expected,
      discrepancyKind,
      hasDiscrepancy: true,
    };
  }
  if (!cleanOptionalText(receiptContext)) {
    return {
      label: fill(t('dispatch.cod.addReceipt'), { iso, amount: expected }),
      tone: 'warn',
      varianceAmount,
      discrepancyKind,
      hasDiscrepancy: varianceAmount !== 0,
    };
  }
  if (varianceAmount === 0) {
    return {
      label: fill(t('dispatch.cod.matched'), { iso, amount: expected }),
      tone: 'good',
      varianceAmount,
      discrepancyKind,
      hasDiscrepancy,
    };
  }
  return {
    label: fill(
      t(discrepancyKind === 'shortfall' ? 'dispatch.cod.shortfall' : 'dispatch.cod.overCollection'),
      {
        iso,
        amount: Math.abs(varianceAmount),
      },
    ),
    tone: 'danger',
    varianceAmount,
    discrepancyKind,
    hasDiscrepancy,
  };
}

export interface RouteStopCloseoutPayloadArgs {
  stopId: string;
  shipmentId: string;
  completionKind?: string;
  failureReason?: string;
  deliveredBoxNumbers?: string;
  expectedCod?: number | null;
  currency?: string | null;
  paymentOutcome?: string;
  paymentMethod?: string;
  paymentAmount?: string;
  receiptContext?: string;
  notes?: string;
  handoverMode?: string;
  handoverModeRow?: LookupOptionWithMetadata | null;
  recipientName?: string;
  recipientClass?: string;
  recipientIdentityKind?: string;
  recipientIdentityLast4?: string;
  otpLast4?: string;
  signatureArtifactId?: string;
  photoArtifactId?: string;
  capturedAt?: string;
  latitude?: string;
  longitude?: string;
  accuracyM?: string;
}

export function buildRouteStopCloseoutPayload(args: RouteStopCloseoutPayloadArgs): {
  payload: Record<string, unknown>;
  deliveryCompletion: Record<string, unknown>;
  paymentCollection: Record<string, unknown> | null;
} {
  const completionKind = cleanOptionalText(args.completionKind);
  const failureReason = cleanOptionalText(args.failureReason);
  if (!completionKind && !failureReason) throw new Error('Completion kind or failure reason is required');
  const delivered = parseBoxNumbers(args.deliveredBoxNumbers ?? '');
  const amount = cleanOptionalText(args.paymentAmount) ? Number(args.paymentAmount) : null;
  if (amount != null && (!Number.isFinite(amount) || amount <= 0)) {
    throw new Error('Collected amount must be greater than zero');
  }

  const expectedCod = Number(args.expectedCod ?? 0);
  if (!Number.isFinite(expectedCod) || expectedCod < 0) {
    throw new Error('Expected COD must be a non-negative number');
  }
  const paymentOutcome = cleanOptionalText(args.paymentOutcome);
  const paymentMethod = cleanOptionalText(args.paymentMethod);
  const receiptContext = cleanOptionalText(args.receiptContext);
  const hasExpectedCod = expectedCod > 0;
  const hasPaymentInput = Boolean(
    paymentOutcome || paymentMethod || cleanOptionalText(args.paymentAmount) || receiptContext,
  );
  const isFailedAttempt = Boolean(failureReason);
  if (!hasExpectedCod && hasPaymentInput) {
    throw new Error('COD payment details are only allowed when this stop has expected COD');
  }
  if (!isFailedAttempt && hasExpectedCod && !paymentOutcome) {
    throw new Error('Payment outcome is required for COD closeout');
  }
  if (!isFailedAttempt && paymentOutcome === 'collected') {
    if (!paymentMethod) throw new Error('Payment method is required when COD is collected');
    if (amount == null) throw new Error('Collected amount is required when COD is collected');
    if (!receiptContext) throw new Error('Receipt context is required when COD is collected');
  }
  const varianceAmount =
    !isFailedAttempt && hasExpectedCod
      ? expectedCod - (paymentOutcome === 'collected' ? (amount ?? 0) : 0)
      : 0;
  const discrepancyKind = paymentOutcome ? paymentDiscrepancyKind(paymentOutcome, varianceAmount) : null;
  const failedAttemptPaymentCollection =
    isFailedAttempt && hasExpectedCod
      ? {
          required: true,
          outcome: 'refused',
          method: null,
          expected_amount: expectedCod,
          collected_amount: 0,
          variance_amount: expectedCod,
          has_discrepancy: true,
          discrepancy_kind: 'refused',
          currency: args.currency ?? null,
          receipt_context: receiptContext,
        }
      : null;
  const paymentCollection =
    failedAttemptPaymentCollection ??
    (!isFailedAttempt && hasExpectedCod
      ? {
          required: true,
          outcome: paymentOutcome,
          method: paymentOutcome === 'collected' ? paymentMethod : null,
          expected_amount: expectedCod,
          collected_amount: paymentOutcome === 'collected' ? (amount ?? 0) : 0,
          variance_amount: varianceAmount,
          has_discrepancy: paymentOutcome === 'refused' || varianceAmount !== 0,
          discrepancy_kind: discrepancyKind,
          currency: args.currency ?? null,
          receipt_context: receiptContext,
        }
      : null);

  const handoverMode = cleanOptionalText(args.handoverMode);
  const recipientName = cleanOptionalText(args.recipientName);
  const recipientClass = cleanOptionalText(args.recipientClass);
  const recipientIdentityKind = cleanOptionalText(args.recipientIdentityKind);
  const recipientIdentityLast4 = sanitizeLast4(args.recipientIdentityLast4);
  if (
    (recipientIdentityKind && !recipientIdentityLast4) ||
    (!recipientIdentityKind && recipientIdentityLast4)
  ) {
    throw new Error('Recipient identity proof requires both identity type and last 4');
  }
  const otpLast4 = sanitizeLast4(args.otpLast4);
  const signatureArtifactId = parseOptionalUuid(args.signatureArtifactId, 'Signature artifact ID');
  const photoArtifactId = parseOptionalUuid(args.photoArtifactId, 'Photo artifact ID');
  const requiresSignature = Boolean(args.handoverModeRow?.metadata?.requires_signature);
  if (!isFailedAttempt && requiresSignature && !signatureArtifactId) {
    throw new Error(
      `${args.handoverModeRow?.label ?? handoverMode ?? 'Selected handover mode'} requires a signature artifact ID`,
    );
  }
  const artifactIds = [signatureArtifactId, photoArtifactId].filter(Boolean) as string[];
  const capturedAt = cleanOptionalText(args.capturedAt);
  const geostamp = parseProofGeostamp(args.latitude, args.longitude, args.accuracyM);
  const completionNotes = cleanOptionalText(args.notes);

  const deliveryProofDetails = {
    ...(handoverMode ? { handover_mode: handoverMode } : {}),
    ...(recipientName ? { recipient_name: recipientName } : {}),
    ...(recipientClass ? { recipient_class: recipientClass } : {}),
    ...(recipientIdentityKind && recipientIdentityLast4
      ? {
          recipient_identity_kind: recipientIdentityKind,
          recipient_identity_last4: recipientIdentityLast4,
        }
      : {}),
    ...(otpLast4 ? { otp_confirmed: true, otp_last4: otpLast4 } : {}),
    ...(signatureArtifactId ? { signature_artifact_id: signatureArtifactId } : {}),
    ...(photoArtifactId ? { photo_artifact_id: photoArtifactId } : {}),
    ...(artifactIds.length ? { artifact_ids: artifactIds } : {}),
    ...(capturedAt ? { captured_at: capturedAt } : {}),
    ...(geostamp ? { geostamp } : {}),
  };
  const exceptionProofDetails = {
    ...(artifactIds.length ? { artifact_ids: artifactIds } : {}),
    ...(capturedAt ? { captured_at: capturedAt } : {}),
    ...(geostamp ? { geostamp } : {}),
  };
  const proofDetails = isFailedAttempt ? exceptionProofDetails : deliveryProofDetails;
  const pod = {
    completion_kind: completionKind ?? (isFailedAttempt ? 'not_delivered' : undefined),
    ...proofDetails,
  };

  const exceptionEvidence = isFailedAttempt
    ? {
        ...(completionNotes ? { notes: completionNotes } : {}),
        ...(capturedAt ? { captured_at: capturedAt } : {}),
        ...(geostamp ? { geostamp } : {}),
        proof_artifact_count: artifactIds.length,
      }
    : null;
  const deliveryAttempt = isFailedAttempt
    ? {
        outcome: 'not_delivered',
        reason: failureReason,
        dispatch_exception_reason: failureReason,
        exception_reason: failureReason,
        attempted_at: capturedAt || new Date().toISOString(),
        ...(artifactIds.length ? { artifact_ids: artifactIds } : {}),
        ...(exceptionEvidence ? { exception_evidence: exceptionEvidence } : {}),
        route_stop_outcome: 'attempted',
      }
    : null;

  const deliveryCompletion = {
    completion_kind: completionKind ?? 'not_delivered',
    ...(delivered ? { delivered_box_numbers: delivered } : {}),
    ...(paymentCollection ? { payment_collection: paymentCollection } : {}),
    ...(completionNotes ? { notes: completionNotes, completion_notes: completionNotes } : {}),
    ...(failureReason ? { status_reason: failureReason, exception_reason: failureReason } : {}),
    ...(deliveryAttempt ? { delivery_attempt: deliveryAttempt } : {}),
    ...proofDetails,
    pod,
  };

  const payload = {
    route_stop_id: args.stopId,
    shipment_id: args.shipmentId,
    route_stop_completion: deliveryCompletion,
    ...(isFailedAttempt ? {} : { delivery_completion: deliveryCompletion }),
    completion_kind: completionKind ?? 'not_delivered',
    ...(failureReason
      ? {
          status_reason: failureReason,
          outcome_reason: failureReason,
          exception_reason: failureReason,
          delivery_attempt: deliveryAttempt,
          exception_evidence: exceptionEvidence,
          ...(hasExpectedCod ? { payment_outcome: 'refused' } : {}),
        }
      : {}),
    ...(paymentCollection ? { payment_collection: paymentCollection } : {}),
    ...proofDetails,
    pod,
  };
  return { payload, deliveryCompletion, paymentCollection };
}

export function routeStopCloseoutDisabledReason(
  args: {
    task: unknown | null | undefined;
    departureConfirmedAt: string | null | undefined;
    pending?: boolean;
  },
  t: Translate = englishT,
): string | null {
  if (!args.task) return t('dispatch.closeoutReason.notReady');
  const status = String((args.task as Record<string, unknown>).status ?? '')
    .trim()
    .toLowerCase();
  if (['completed', 'closed', 'resolved', 'done'].includes(status))
    return t('dispatch.closeoutReason.alreadyClosed');
  if (['cancelled', 'canceled', 'void', 'rejected'].includes(status))
    return t('dispatch.closeoutReason.notActionable');
  if (!args.departureConfirmedAt) return t('dispatch.closeoutReason.confirmDeparture');
  if (args.pending) return t('dispatch.closeoutReason.saving');
  return null;
}

// W14-1 — prefer the directory's projected `run_display_id`; fall back to the
// same shared formatter the projection uses so the chip never changes shape.
export function routeRunDirectoryDisplayId(
  id: string,
  directory: RouteRunDirectoryRow | null | undefined,
): string {
  const projected = typeof directory?.run_display_id === 'string' ? directory.run_display_id.trim() : '';
  return projected || formatRunDisplayId(id);
}

// CLAIM-OPERATIONS-WIRING (Phase C1) — COD float limit reads from the
// canonical `cod.float.max_per_driver` settings category (seed sv_160 /
// sv_161; AGENTS.md ladder). NO fallback constants — when the resolver
// cannot deliver a numeric value, the COD float card surfaces a loud
// error StateView instead of substituting a literal limit.

export function shipmentShortLabel(id: string | null | undefined, t: Translate = englishT): string {
  const suffix = String(id ?? '')
    .slice(-6)
    .toUpperCase();
  return suffix ? fill(t('dispatch.shipmentShort'), { suffix }) : t('dispatch.shipmentBare');
}

export function dispatchReadErrorMessage(reason: unknown, t: Translate = englishT): string {
  return reason instanceof Error && reason.message ? reason.message : t('dispatch.readError');
}

export function dispatchMutationErrorMessage(
  reason: unknown,
  fallback: string,
  t: Translate,
  fmtList: FmtList,
): string {
  const message = reason instanceof Error ? reason.message : String(reason ?? '');
  const departureScanOutMessage = dispatchDepartureScanOutErrorMessage(message, t, fmtList);
  if (departureScanOutMessage) return departureScanOutMessage;
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

export function dispatchDepartureScanOutErrorMessage(
  message: string,
  t: Translate,
  fmtList: FmtList,
): string | null {
  const missing = dispatchBracketedValues(message, 'missing_route_stop_ids');
  const duplicate = dispatchBracketedValues(message, 'duplicate_route_stop_ids');
  const unexpected = dispatchBracketedValues(message, 'unexpected_barcodes');
  if (!missing.length && !duplicate.length && !unexpected.length) return null;
  const details = [
    missing.length ? fill(t('dispatch.departureBlocked.missingStops'), { ids: fmtList(missing) }) : null,
    duplicate.length
      ? fill(t('dispatch.departureBlocked.duplicateStops'), { ids: fmtList(duplicate) })
      : null,
    unexpected.length
      ? fill(t('dispatch.departureBlocked.unexpectedBarcodes'), { ids: fmtList(unexpected) })
      : null,
  ].filter(Boolean);
  return fill(t('dispatch.departureBlocked.message'), {
    details: details.join(t('dispatch.departureBlocked.separator')),
  });
}

export function dispatchBracketedValues(message: string, key: string): string[] {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escapedKey}\\s*\\[([^\\]]*)\\]`).exec(message);
  if (!match) return [];
  return match[1]
    .split(',')
    .map((part) =>
      part
        .trim()
        .replace(/^["']|["']$/g, '')
        .trim(),
    )
    .filter(Boolean);
}

export function dispatchText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function routeRunTenantActionDisabledReason(
  run: Pick<RouteRunRow, 'organization_id'> | null | undefined,
  activeTenantId: string | null | undefined,
  t: Translate = englishT,
): string | undefined {
  const runOrgId = dispatchText(run?.organization_id);
  const activeId = dispatchText(activeTenantId);
  if (runOrgId && activeId && runOrgId !== activeId) {
    return t('dispatch.tenant.run');
  }
  return undefined;
}

export function routeStopTenantActionDisabledReason(
  stop: Pick<RouteStopRow, 'organization_id'> | null | undefined,
  run: Pick<RouteRunRow, 'organization_id'> | null | undefined,
  activeTenantId: string | null | undefined,
  t: Translate = englishT,
): string | undefined {
  const stopOrgId = dispatchText(run?.organization_id) ?? dispatchText(stop?.organization_id);
  const activeId = dispatchText(activeTenantId);
  if (stopOrgId && activeId && stopOrgId !== activeId) {
    return t('dispatch.tenant.stop');
  }
  return undefined;
}

const LOADED_TONES: readonly ChipKind[] = ['good', 'warn'];
/** The parcel is on this run: scanned once or more, and not flagged as belonging elsewhere. */
export function routeStopIsLoaded(
  stop: Pick<RouteStopRow, 'load_scan_count' | 'load_scan_status' | 'last_load_scanned_at'>,
): boolean {
  return LOADED_TONES.includes(routeStopLoadScanStatus(stop).tone);
}

const STOP_RESULT_TONES = {
  delivered: 'good',
  partial: 'warn',
  failed: 'danger',
  held: 'warn',
  returned: 'neutral',
  skipped: 'neutral',
  cancelled: 'neutral',
  closed: 'neutral',
} as const satisfies Record<string, ChipKind>;
export type RouteStopResult = keyof typeof STOP_RESULT_TONES;

/** Outcome of a stop from the server's closeout read-back, else from its finished task. Null while open. */
export function routeStopResult(
  stop: Pick<RouteStopRow, 'metadata'>,
  task: Pick<RouteStopTaskRow, 'status'> | null | undefined,
): RouteStopResult | null {
  const state = String(stop.metadata?.closeout?.state ?? '').toLowerCase();
  if (state in STOP_RESULT_TONES) return state as RouteStopResult;
  const status = String(task?.status ?? '')
    .trim()
    .toLowerCase();
  return ['completed', 'closed', 'resolved', 'done'].includes(status) ? 'closed' : null;
}

export function routeStopResultTone(result: RouteStopResult): ChipKind {
  return STOP_RESULT_TONES[result];
}

export function routeRunIsFinished(run: Pick<RouteRunRow, 'status'>): boolean {
  return ['completed', 'cancelled', 'canceled', 'closed'].includes(String(run.status ?? '').toLowerCase());
}

/** What the run lists, the run header and the move panel show for one run. */
export interface DispatchRunView {
  run: RouteRunRow;
  label: string;
  /** Driver name, or the partner's name on a partner run. */
  owner: string;
  vehicle: string;
  partnerOwned: boolean;
  stopCount: number;
  codTotal: number;
  departed: boolean;
  /** Loaded stops before departure, closed stops after it. Null when the run is finished or has no stops to count. */
  progress: { kind: 'loaded' | 'closed'; done: number; total: number } | null;
  statusLabel: string;
  statusTone: ChipKind;
  updated: boolean;
  disabledReason: string | undefined;
  capacity: DispatchRunCapacity | null;
  /** The selected stops can be moved to this run. */
  canMoveHere: boolean;
}

export interface DispatchRunCapacity {
  request: RouteRunAlternateCapacityRequest;
  assigned: boolean;
  disabledReason: string | undefined;
}

/** What the stop table and the phone stop list show for one stop of the selected run. */
export interface DispatchStopView {
  stop: RouteStopRow;
  task: RouteStopTaskRow | null;
  shipmentLabel: string;
  recipient: string | null;
  city: string | null;
  cod: number | null;
  currency: string | null;
  loaded: boolean;
  loadScan: ReturnType<typeof routeStopLoadScanStatus>;
  deliveryOption: ReturnType<typeof routeStopDeliveryOption>;
  result: RouteStopResult | null;
  disabledReason: string | undefined;
  closeDisabledReason: string | undefined;
}

export type DispatchRunFilter = 'all' | 'toDepart' | 'atRisk' | 'partner';

export function filterRunViews(
  views: DispatchRunView[],
  filter: DispatchRunFilter,
  search: string,
): DispatchRunView[] {
  const needle = search.trim().toLowerCase();
  return views.filter((view) => {
    if (filter === 'toDepart' && (view.departed || routeRunIsFinished(view.run))) return false;
    if (filter === 'atRisk' && view.run.status !== 'at_risk') return false;
    if (filter === 'partner' && !view.partnerOwned) return false;
    return (
      !needle || [view.label, view.owner, view.vehicle, view.run.id].join(' ').toLowerCase().includes(needle)
    );
  });
}
