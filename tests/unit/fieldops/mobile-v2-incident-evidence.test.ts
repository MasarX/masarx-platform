/** @jest-environment jsdom */
// #991: FieldOps V2 incident evidence attachment and actor-scoped stop incident
// history readback. Covers evidence upload/registration, multi-report per-stop
// history, pending-until-confirmed state, offline outbox drain transition,
// stop isolation on leave/reopen, and English/Arabic localization. Synthetic IDs only.

import { dirname } from "node:path";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createOutbox, type KeyValueStore } from "@masarx/mobile-core";

import { createMemoryOutboxStore } from "../mobile-core/memory-outbox-fixture";
import {
  activateCompletionReadbackScope,
  invalidateCompletionReadbacks,
  listIncidentReadbacks,
  type CompletionScope,
} from "../../../apps/fieldops/src/mobile-completion-readback-storage";
import {
  MOBILE_V2_INCIDENT_ACTION_KEY,
  MOBILE_V2_INCIDENT_EVIDENCE_BUCKET,
  MOBILE_V2_INCIDENT_READBACK_RPC,
  MOBILE_V2_INCIDENT_REPORT_RPC,
  MOBILE_V2_INCIDENT_RESOURCE_KEY,
  buildMobileV2IncidentEvidenceStorageKey,
  formatMobileV2StopIncidentEvidenceCount,
  formatMobileV2StopIncidentReviewLine,
  formatMobileV2StopIncidentReviewStatus,
  formatMobileV2StopIncidentTypeLabel,
  mapRouteStopIncidentLookupToTypes,
  readMobileV2StopIncidentHistory,
  selectRouteStopSourceTask,
  submitMobileV2RouteStopIncident,
  uploadAndRegisterMobileV2IncidentPhoto,
  type MobileV2StopIncidentHistoryState,
} from "../../../apps/fieldops/src/mobile-v2-incident-evidence";
import { createMobileV2IncidentOutboxObserver } from "../../../apps/fieldops/src/mobile-v2-stop-incident-hook";
import {
  MobileV2RpcProvider,
  drainMobileV2Outbox,
  mobileV2IncidentMatchesWrite,
  useMobileV2OutboxDrainer,
  type MobileV2SupabaseClient,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";

const ORG_ID = "10000000-0000-4000-8000-000000000001";
const ACTOR_ID = "20000000-0000-4000-8000-000000000002";
const OTHER_ACTOR_ID = "20000000-0000-4000-8000-000000000099";
const ROUTE_RUN_ID = "30000000-0000-4000-8000-000000000003";
const STOP_A_ID = "40000000-0000-4000-8000-000000000004";
const STOP_B_ID = "40000000-0000-4000-8000-000000000005";
const TASK_A_ID = "50000000-0000-4000-8000-000000000006";
const TASK_B_ID = "50000000-0000-4000-8000-000000000007";
const ARTIFACT_1 = "60000000-0000-4000-8000-000000000011";
const ARTIFACT_2 = "60000000-0000-4000-8000-000000000012";
const ARTIFACT_3 = "60000000-0000-4000-8000-000000000013";
const REVIEW_TASK_1 = "70000000-0000-4000-8000-000000000021";
const REVIEW_TASK_2 = "70000000-0000-4000-8000-000000000022";
const EVENT_1 = "80000000-0000-4000-8000-000000000031";
const EVENT_2 = "80000000-0000-4000-8000-000000000032";
const SCOPE: CompletionScope = {
  actor: ACTOR_ID,
  scope: JSON.stringify([ORG_ID, "tenant", null]),
};

function createMemoryKv(): KeyValueStore {
  const map = new Map<string, unknown>();
  return {
    init: async () => undefined,
    get: async (key) => map.get(key) ?? null,
    set: async (key, value) => {
      map.set(key, value);
    },
    remove: async (key) => {
      map.delete(key);
    },
    clear: async () => {
      const size = map.size;
      map.clear();
      return size;
    },
  };
}

function makeProof(input: {
  readonly sourceTaskId: string;
  readonly routeStopId: string;
  readonly incidentTaskId: string;
  readonly incidentTaskStatus: string;
  readonly taskEventId: string;
  readonly incidentType: string;
  readonly summary: string;
  readonly artifactIds: ReadonlyArray<string>;
  readonly actorId?: string;
}) {
  return {
    source_task: { id: input.sourceTaskId, status: "in_progress" },
    incident_task: {
      id: input.incidentTaskId,
      status: input.incidentTaskStatus,
      assigned_to: null,
      queue_key: "dispatch_exceptions",
      task_event_id: input.taskEventId,
    },
    incident: {
      type: input.incidentType,
      summary: input.summary,
      artifact_ids: [...input.artifactIds],
      reported_by_user_id: input.actorId ?? ACTOR_ID,
    },
    route_stop_id: input.routeStopId,
    route_run_id: ROUTE_RUN_ID,
    shipment_id: null,
  };
}

function collectNodeText(node: React.ReactNode): string[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(collectNodeText);
  if (!React.isValidElement<Record<string, unknown>>(node)) return [];
  const p = node.props;
  const out: string[] = [];
  for (const key of ["label", "title", "subtitle", "accessibilityLabel", "placeholder"] as const) {
    if (typeof p[key] === "string") out.push(p[key] as string);
  }
  if (p.right !== undefined) out.push(...collectNodeText(p.right as React.ReactNode));
  if (p.primary !== undefined) out.push(...collectNodeText(p.primary as React.ReactNode));
  if (p.children !== undefined) out.push(...collectNodeText(p.children as React.ReactNode));
  return out;
}

beforeAll(() => {
  const fieldopsDir = dirname(
    require.resolve("../../../apps/fieldops/src/mobile-v2-sheet-incident"),
  );
  jest.doMock(
    require.resolve("react", { paths: [fieldopsDir] }),
    () => jest.requireActual("react"),
  );
  const mockNative = () => ({
    Appearance: { getColorScheme: () => "light", addChangeListener: () => ({ remove: () => undefined }) },
    Platform: { OS: "android", Version: 35, select: (options: { readonly default?: unknown }) => options.default },
    Pressable: "Pressable",
    StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
    Text: "Text",
    TextInput: "TextInput",
    View: "View",
  });
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // Hoisted dependency is already covered by the module-name mock.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
});

beforeEach(async () => {
  await invalidateCompletionReadbacks();
  activateCompletionReadbackScope(SCOPE.actor, SCOPE.scope);
});

describe("FieldOps V2 incident evidence upload & registration (#991)", () => {
  test("uploads photo to fieldops-evidence with org-scoped key and registers via register_mobile_artifact_v1", async () => {
    const upload = jest.fn(async () => ({ error: null }));
    const from = jest.fn(() => ({ upload }));
    const apiRpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === "register_mobile_artifact_v1") {
        return { data: [{ artifact_id: ARTIFACT_1, created: true }], error: null };
      }
      return { data: null, error: null, args };
    });
    const supabase = {
      storage: { from },
      schema: () => ({ rpc: apiRpc }),
    } as unknown as MobileV2SupabaseClient;

    const artifact = await uploadAndRegisterMobileV2IncidentPhoto({
      supabase,
      organizationId: ORG_ID,
      subjectId: STOP_A_ID,
      activeRole: "driver",
      routeStopId: STOP_A_ID,
      sourceTaskId: TASK_A_ID,
      uniqueId: "shot-1",
      capture: {
        mimeType: "image/jpeg",
        base64: "AQIDBA==",
        capturedAt: "2026-12-06T12:00:00Z",
      },
    });

    const expectedKey = buildMobileV2IncidentEvidenceStorageKey({
      organizationId: ORG_ID,
      subjectId: STOP_A_ID,
      uniqueId: "shot-1",
      extension: "jpg",
    });
    expect(expectedKey).toBe(`${ORG_ID}/${STOP_A_ID}/incident-shot-1.jpg`);
    expect(from).toHaveBeenCalledWith(MOBILE_V2_INCIDENT_EVIDENCE_BUCKET);
    expect(upload).toHaveBeenCalledWith(expectedKey, expect.any(ArrayBuffer), {
      contentType: "image/jpeg",
      upsert: false,
    });
    expect(apiRpc).toHaveBeenCalledWith("register_mobile_artifact_v1", {
      p_artifact: expect.objectContaining({
        organization_id: ORG_ID,
        storage_bucket: MOBILE_V2_INCIDENT_EVIDENCE_BUCKET,
        storage_key: expectedKey,
        mime_type: "image/jpeg",
        size_bytes: 4,
        source_system: "fieldops_mobile_v2",
        metadata: expect.objectContaining({
          surface: "mobile_v2_incident",
          route_stop_id: STOP_A_ID,
          source_task_id: TASK_A_ID,
        }),
      }),
    });
    expect(artifact).toEqual({
      artifactId: ARTIFACT_1,
      storageKey: expectedKey,
      mimeType: "image/jpeg",
      capturedAt: "2026-12-06T12:00:00Z",
    });
  });

  test("rejects empty capture data and missing registered artifact IDs", async () => {
    const supabase = {
      storage: { from: () => ({ upload: jest.fn(async () => ({ error: null })) }) },
      schema: () => ({ rpc: jest.fn(async () => ({ data: [{ artifact_id: "" }], error: null })) }),
    } as unknown as MobileV2SupabaseClient;

    await expect(
      uploadAndRegisterMobileV2IncidentPhoto({
        supabase,
        organizationId: ORG_ID,
        subjectId: STOP_A_ID,
        activeRole: "driver",
        capture: { mimeType: "image/jpeg", base64: "   ", capturedAt: "2026-12-06T12:00:00Z" },
      }),
    ).rejects.toThrow("incident_photo_empty");

    await expect(
      uploadAndRegisterMobileV2IncidentPhoto({
        supabase,
        organizationId: ORG_ID,
        subjectId: STOP_A_ID,
        activeRole: "driver",
        capture: { mimeType: "image/jpeg", base64: "AQID", capturedAt: "2026-12-06T12:00:00Z" },
      }),
    ).rejects.toThrow("incident_artifact_registration_missing_id");
  });

  test("standalone mobileV2IncidentMatchesWrite validates photoPath when supplied", () => {
    const write = {
      ok: true as const,
      decision_log_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      incident_id: "11111111-2222-4333-8444-555555555555",
      state: "high",
    };
    const readback = {
      incidentId: write.incident_id,
      decisionLogId: write.decision_log_id,
      typeId: "collision",
      severity: "high",
      statement: "Bumper damage at gate",
      stopId: null,
      photoPath: `${ORG_ID}/incident/photo-1.jpg`,
      submittedAt: "2026-12-06T12:00:00Z",
    };
    expect(
      mobileV2IncidentMatchesWrite(
        readback,
        write,
        "collision",
        "high",
        "Bumper damage at gate",
        `${ORG_ID}/incident/photo-1.jpg`,
      ),
    ).toBe(true);
    expect(
      mobileV2IncidentMatchesWrite(
        readback,
        write,
        "collision",
        "high",
        "Bumper damage at gate",
        `${ORG_ID}/incident/other.jpg`,
      ),
    ).toBe(false);
  });
});

describe("FieldOps V2 stop-scoped source task & lookup mapping (#991)", () => {
  test("selects only the actor's route_stop_execute task for the selected stop", () => {
    const items = [
      {
        id: TASK_B_ID,
        resource_type: "route_stop",
        resource_id: STOP_B_ID,
        task_type_key: "route_stop_execute",
        assigned_to: ACTOR_ID,
        status: "in_progress",
      },
      {
        id: REVIEW_TASK_1,
        resource_type: "route_stop",
        resource_id: STOP_A_ID,
        task_type_key: "route_stop_incident_review",
        assigned_to: ACTOR_ID,
        status: "open",
      },
      {
        id: "50000000-0000-4000-8000-000000000099",
        resource_type: "route_stop",
        resource_id: STOP_A_ID,
        task_type_key: "route_stop_execute",
        assigned_to: OTHER_ACTOR_ID,
        status: "in_progress",
      },
      {
        id: TASK_A_ID,
        resource_type: "route_stop",
        resource_id: STOP_A_ID,
        task_type_key: "route_stop_execute",
        assigned_to: ACTOR_ID,
        status: "in_progress",
      },
    ];
    expect(selectRouteStopSourceTask({ items }, STOP_A_ID, ACTOR_ID)).toEqual({
      id: TASK_A_ID,
      status: "in_progress",
      assignedTo: ACTOR_ID,
      routeStopId: STOP_A_ID,
      actionable: true,
    });
    expect(selectRouteStopSourceTask({ items }, STOP_A_ID, OTHER_ACTOR_ID)).toEqual({
      id: "50000000-0000-4000-8000-000000000099",
      status: "in_progress",
      assignedTo: OTHER_ACTOR_ID,
      routeStopId: STOP_A_ID,
      actionable: true,
    });
  });

  test("maps route_stop_incident_type lookup values to photo + statement incident types", () => {
    const mapped = mapRouteStopIncidentLookupToTypes([
      { value: "incident", label: "Incident", isDefault: true, sortOrder: 10 },
      { value: "package_damage", label: "Package damage", isDefault: false, sortOrder: 20 },
    ]);
    expect(mapped).toHaveLength(2);
    expect(mapped[0]).toMatchObject({ id: "incident", needs: ["photo", "statement"] });
    expect(mapped[1]).toMatchObject({ id: "package_damage", needs: ["photo", "statement"] });
  });
});

describe("FieldOps V2 stop incident history, multi-report, pending & leave/reopen (#991)", () => {
  test("verifies two reports with persisted evidence on the same stop and isolates them from other stops across leave/reopen", async () => {
    const cacheStore = createMemoryKv();
    const proofs = new Map<string, ReturnType<typeof makeProof>>();
    const proof1 = makeProof({
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentTaskId: REVIEW_TASK_1,
      incidentTaskStatus: "open",
      taskEventId: EVENT_1,
      incidentType: "incident",
      summary: "Gate locked by security",
      artifactIds: [ARTIFACT_1],
    });
    const proof2 = makeProof({
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentTaskId: REVIEW_TASK_2,
      incidentTaskStatus: "in_progress",
      taskEventId: EVENT_2,
      incidentType: "package_damage",
      summary: "Outer carton wet on arrival",
      artifactIds: [ARTIFACT_2, ARTIFACT_3],
    });
    proofs.set(`${REVIEW_TASK_1}:${EVENT_1}`, proof1);
    proofs.set(`${REVIEW_TASK_2}:${EVENT_2}`, proof2);

    const apiRpc = jest.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === MOBILE_V2_INCIDENT_REPORT_RPC) {
        const params = args.p_params as Record<string, unknown>;
        return {
          data: params.retry_key === "queue-inc-1" ? proof1 : proof2,
          error: null,
        };
      }
      if (name === MOBILE_V2_INCIDENT_READBACK_RPC) {
        const key = `${args.p_incident_task_id}:${args.p_incident_task_event_id}`;
        return { data: proofs.get(key) ?? null, error: null };
      }
      return { data: null, error: null };
    });
    const supabase = { schema: () => ({ rpc: apiRpc }) } as unknown as MobileV2SupabaseClient;
    const readScope = async () => SCOPE;

    const first = await submitMobileV2RouteStopIncident({
      supabase,
      cacheStore,
      online: true,
      scope: SCOPE,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentType: "incident",
      summary: "Gate locked by security",
      artifactIds: [ARTIFACT_1],
      queueId: "queue-inc-1",
      readScope,
    });
    const second = await submitMobileV2RouteStopIncident({
      supabase,
      cacheStore,
      online: true,
      scope: SCOPE,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentType: "package_damage",
      summary: "Outer carton wet on arrival",
      artifactIds: [ARTIFACT_2, ARTIFACT_3],
      queueId: "queue-inc-2",
      readScope,
    });

    expect(first.status).toBe("accepted");
    expect(second.status).toBe("accepted");
    expect(apiRpc).toHaveBeenCalledWith(MOBILE_V2_INCIDENT_REPORT_RPC, {
      p_action_key: MOBILE_V2_INCIDENT_ACTION_KEY,
      p_resource_key: MOBILE_V2_INCIDENT_RESOURCE_KEY,
      p_selection_ids: [TASK_A_ID],
      p_selection_id: TASK_A_ID,
      p_selection_count: 1,
      p_params: {
        incident_type: "package_damage",
        summary: "Outer carton wet on arrival",
        retry_key: "queue-inc-2",
        artifact_ids: [ARTIFACT_2, ARTIFACT_3],
      },
    });

    // Leave Stop A -> open Stop B: Stop B has zero reports and never inherits Stop A's history.
    const stopBHistory = await readMobileV2StopIncidentHistory({
      supabase,
      cacheStore,
      online: true,
      actor: SCOPE.actor,
      scope: SCOPE.scope,
      sourceTaskId: TASK_B_ID,
      routeStopId: STOP_B_ID,
      readScope,
    });
    expect(stopBHistory).toEqual([]);

    // Reopen Stop A: both reports verify against ui_get_route_stop_incident_readback_v1 with evidence & review status.
    const stopAHistory = await readMobileV2StopIncidentHistory({
      supabase,
      cacheStore,
      online: true,
      actor: SCOPE.actor,
      scope: SCOPE.scope,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      readScope,
    });
    expect(stopAHistory).toHaveLength(2);
    expect(stopAHistory?.[0]).toMatchObject({
      queueId: "queue-inc-1",
      state: "verified",
      artifactIds: [ARTIFACT_1],
      proof: {
        incidentTaskId: REVIEW_TASK_1,
        incidentTaskStatus: "open",
        incidentTaskEventId: EVENT_1,
        incidentType: "incident",
        summary: "Gate locked by security",
        artifactIds: [ARTIFACT_1],
      },
    });
    expect(stopAHistory?.[1]).toMatchObject({
      queueId: "queue-inc-2",
      state: "verified",
      artifactIds: [ARTIFACT_2, ARTIFACT_3],
      proof: {
        incidentTaskId: REVIEW_TASK_2,
        incidentTaskStatus: "in_progress",
        incidentTaskEventId: EVENT_2,
        incidentType: "package_damage",
        summary: "Outer carton wet on arrival",
        artifactIds: [ARTIFACT_2, ARTIFACT_3],
      },
    });
  });

  test("keeps offline reports pending until outbox drain and server readback confirm them", async () => {
    const cacheStore = createMemoryKv();
    const outbox = createOutbox(createMemoryOutboxStore());
    const proof = makeProof({
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentTaskId: REVIEW_TASK_1,
      incidentTaskStatus: "open",
      taskEventId: EVENT_1,
      incidentType: "incident",
      summary: "Road closed near stop",
      artifactIds: [ARTIFACT_1],
    });

    const apiRpc = jest.fn((name: string) => {
      const response = (async () => {
        if (name === "ui_me_v1") {
          return {
            data: {
              user: { id: ACTOR_ID },
              org: { id: ORG_ID },
              access_scope: { scope_type: "tenant", scope_id: null },
            },
            error: null,
          };
        }
        if (name === MOBILE_V2_INCIDENT_REPORT_RPC || name === MOBILE_V2_INCIDENT_READBACK_RPC) {
          return { data: proof, error: null };
        }
        return { data: null, error: null };
      })();
      return Object.assign(response, { abortSignal: () => response });
    });
    const supabase = {
      auth: { getUser: jest.fn(async () => ({ data: { user: { id: ACTOR_ID } }, error: null })) },
      schema: () => ({ rpc: apiRpc }),
    } as unknown as MobileV2SupabaseClient;
    const readScope = async () => SCOPE;

    // Submit while offline -> queued in outbox, pending in readback.
    const outcome = await submitMobileV2RouteStopIncident({
      supabase,
      cacheStore,
      outbox,
      online: false,
      scope: SCOPE,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentType: "incident",
      summary: "Road closed near stop",
      artifactIds: [ARTIFACT_1],
      queueId: "queue-offline-1",
      readScope,
    });
    expect(outcome).toEqual({ status: "queued", queueId: "queue-offline-1" });

    const pendingOffline = await readMobileV2StopIncidentHistory({
      supabase,
      cacheStore,
      online: false,
      actor: SCOPE.actor,
      scope: SCOPE.scope,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      readScope,
    });
    expect(pendingOffline).toEqual([
      {
        queueId: "queue-offline-1",
        taskId: TASK_A_ID,
        routeStopId: STOP_A_ID,
        artifactIds: [ARTIFACT_1],
        state: "pending",
        proof: null,
      },
    ]);

    // Still unaccepted even if online before outbox drain finishes -> stays pending!
    const pendingBeforeDrain = await readMobileV2StopIncidentHistory({
      supabase,
      cacheStore,
      online: true,
      actor: SCOPE.actor,
      scope: SCOPE.scope,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      readScope,
    });
    expect(pendingBeforeDrain?.[0]?.state).toBe("pending");
    expect(pendingBeforeDrain?.[0]?.proof).toBeNull();

    // Drain outbox with the V2 incident observer -> persists accepted receipt.
    const observer = createMobileV2IncidentOutboxObserver(cacheStore, supabase);
    const drainResult = await drainMobileV2Outbox({
      supabase,
      outbox,
      force: true,
      onSucceeded: observer,
    });
    expect(drainResult.succeeded).toBe(1);

    // Server readback now confirms the report.
    const verifiedAfterDrain = await readMobileV2StopIncidentHistory({
      supabase,
      cacheStore,
      online: true,
      actor: SCOPE.actor,
      scope: SCOPE.scope,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      readScope,
    });
    expect(verifiedAfterDrain?.[0]?.state).toBe("verified");
    expect(verifiedAfterDrain?.[0]?.proof?.incidentTaskId).toBe(REVIEW_TASK_1);
    expect(verifiedAfterDrain?.[0]?.proof?.artifactIds).toEqual([ARTIFACT_1]);
  });

  test("useMobileV2OutboxDrainer invokes MobileV2RpcContext.onOutboxEntrySucceeded when params.onSucceeded is omitted", async () => {
    const cacheStore = createMemoryKv();
    const outbox = createOutbox(createMemoryOutboxStore());
    const proof = makeProof({
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentTaskId: REVIEW_TASK_1,
      incidentTaskStatus: "open",
      taskEventId: EVENT_1,
      incidentType: "incident",
      summary: "Road flooded near dropoff",
      artifactIds: [ARTIFACT_1],
    });
    const apiRpc = jest.fn((name: string) => {
      const response = (async () => {
        if (name === "ui_me_v1") {
          return {
            data: {
              user: { id: ACTOR_ID },
              org: { id: ORG_ID },
              access_scope: { scope_type: "tenant", scope_id: null },
            },
            error: null,
          };
        }
        if (name === MOBILE_V2_INCIDENT_REPORT_RPC || name === MOBILE_V2_INCIDENT_READBACK_RPC) {
          return { data: proof, error: null };
        }
        return { data: null, error: null };
      })();
      return Object.assign(response, { abortSignal: () => response });
    });
    const supabase = {
      auth: { getUser: jest.fn(async () => ({ data: { user: { id: ACTOR_ID } }, error: null })) },
      schema: () => ({ rpc: apiRpc }),
    } as unknown as MobileV2SupabaseClient;

    await submitMobileV2RouteStopIncident({
      supabase,
      outbox,
      cacheStore,
      online: false,
      scope: SCOPE,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentType: "incident",
      summary: "Road flooded near dropoff",
      artifactIds: [ARTIFACT_1],
      queueId: "queue-context-observer-1",
      readScope: async () => SCOPE,
    });

    const observer = createMobileV2IncidentOutboxObserver(cacheStore, supabase);
    expect(observer).toBeDefined();
    const onOutboxEntrySucceeded = jest.fn(observer!);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { readonly children: React.ReactNode }) =>
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(MobileV2RpcProvider, {
          value: {
            supabase,
            activeRole: "driver",
            policyContext: {},
            outbox,
            onOutboxEntrySucceeded,
          },
          children,
        }),
      );

    const { unmount } = renderHook(
      () => useMobileV2OutboxDrainer({ outbox, online: true, tickMs: 60_000 }),
      { wrapper },
    );
    try {
      await waitFor(() => expect(onOutboxEntrySucceeded).toHaveBeenCalledTimes(1));
      await waitFor(async () => {
        const verified = await readMobileV2StopIncidentHistory({
          supabase,
          cacheStore,
          online: true,
          actor: SCOPE.actor,
          scope: SCOPE.scope,
          sourceTaskId: TASK_A_ID,
          routeStopId: STOP_A_ID,
          readScope: async () => SCOPE,
        });
        expect(verified?.[0]?.state).toBe("verified");
        expect(verified?.[0]?.proof?.incidentTaskId).toBe(REVIEW_TASK_1);
      });
    } finally {
      unmount();
      queryClient.clear();
    }
  });

  test("removes unqueued draft on non-retryable server refusal and fails closed when scope authority changes", async () => {
    const cacheStore = createMemoryKv();
    const apiRpc = jest.fn(async () => ({
      data: null,
      error: Object.assign(new Error("route_stop_incident_forbidden"), { code: "42501" }),
    }));
    const supabase = { schema: () => ({ rpc: apiRpc }) } as unknown as MobileV2SupabaseClient;

    await expect(
      submitMobileV2RouteStopIncident({
        supabase,
        cacheStore,
        online: true,
        scope: SCOPE,
        sourceTaskId: TASK_A_ID,
        routeStopId: STOP_A_ID,
        incidentType: "incident",
        summary: "Unauthorized attempt",
        artifactIds: [ARTIFACT_1],
        queueId: "queue-denied",
        readScope: async () => SCOPE,
      }),
    ).rejects.toThrow("route_stop_incident_forbidden");

    expect(await listIncidentReadbacks(cacheStore, SCOPE.actor, SCOPE.scope, TASK_A_ID)).toEqual([]);

    // Now seed one accepted receipt and verify missing authority throws rather than verifying.
    const validProof = makeProof({
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentTaskId: REVIEW_TASK_1,
      incidentTaskStatus: "open",
      taskEventId: EVENT_1,
      incidentType: "incident",
      summary: "Gate locked",
      artifactIds: [ARTIFACT_1],
    });
    const okSupabase = {
      schema: () => ({ rpc: jest.fn(async () => ({ data: validProof, error: null })) }),
    } as unknown as MobileV2SupabaseClient;
    await submitMobileV2RouteStopIncident({
      supabase: okSupabase,
      cacheStore,
      online: true,
      scope: SCOPE,
      sourceTaskId: TASK_A_ID,
      routeStopId: STOP_A_ID,
      incidentType: "incident",
      summary: "Gate locked",
      artifactIds: [ARTIFACT_1],
      queueId: "queue-auth-check",
      readScope: async () => SCOPE,
    });

    await expect(
      readMobileV2StopIncidentHistory({
        supabase: okSupabase,
        cacheStore,
        online: true,
        actor: SCOPE.actor,
        scope: SCOPE.scope,
        sourceTaskId: TASK_A_ID,
        routeStopId: STOP_A_ID,
        readScope: async () => ({ actor: OTHER_ACTOR_ID, scope: SCOPE.scope }),
      }),
    ).rejects.toThrow("Incident readback authority unavailable.");
  });
});

describe("FieldOps V2 stop incident history UI copy & Arabic/English localization (#991)", () => {
  const sampleHistory: MobileV2StopIncidentHistoryState = {
    displayState: "verified",
    sourceTaskId: TASK_A_ID,
    canReport: true,
    isRefreshing: false,
    items: [
      {
        queueId: "q-1",
        taskId: TASK_A_ID,
        routeStopId: STOP_A_ID,
        artifactIds: [ARTIFACT_1, ARTIFACT_2],
        state: "verified",
        proof: {
          sourceTaskId: TASK_A_ID,
          sourceTaskStatus: "in_progress",
          incidentTaskId: REVIEW_TASK_1,
          incidentTaskStatus: "in_progress",
          incidentTaskEventId: EVENT_1,
          queueKey: "dispatch_exceptions",
          incidentType: "package_damage",
          summary: "Outer carton wet",
          artifactIds: [ARTIFACT_1, ARTIFACT_2],
          reportedByUserId: ACTOR_ID,
          routeStopId: STOP_A_ID,
          routeRunId: ROUTE_RUN_ID,
          shipmentId: null,
        },
      },
      {
        queueId: "q-2",
        taskId: TASK_A_ID,
        routeStopId: STOP_A_ID,
        artifactIds: [ARTIFACT_3],
        state: "pending",
        proof: null,
      },
    ],
  };

  test("renders confirmed + pending reports in English, ar-SA (Arabic-Indic), and ar-AE (Latin) with zero English leaks in Arabic", () => {
    const { MobileV2StopIncidentHistorySection } = require(
      "../../../apps/fieldops/src/mobile-v2-stop-incident-history",
    ) as typeof import("../../../apps/fieldops/src/mobile-v2-stop-incident-history");

    const enTexts = collectNodeText(
      MobileV2StopIncidentHistorySection({
        theme: MOBILE_V2_THEMES.light,
        locale: "en-SA",
        history: sampleHistory,
        onRefresh: () => undefined,
      }),
    );
    const enJoined = enTexts.join("\n");
    expect(enJoined).toContain("Stop incident reports");
    expect(enJoined).toContain("2 reported");
    expect(enJoined).toContain("Package damage");
    expect(enJoined).toContain("Confirmed");
    expect(enJoined).toContain("Review: In review · 2 evidence photos");
    expect(enJoined).toContain("Pending confirmation");
    expect(enJoined).toContain("1 evidence photo");
    expect(enJoined).toContain("Refresh status");

    const arSaTexts = collectNodeText(
      MobileV2StopIncidentHistorySection({
        theme: MOBILE_V2_THEMES.light,
        locale: "ar-SA",
        history: {
          ...sampleHistory,
          items: [
            {
              ...sampleHistory.items[0]!,
              proof: { ...sampleHistory.items[0]!.proof!, summary: "الكرتون مبلل من الخارج" },
            },
            sampleHistory.items[1]!,
          ],
        },
        onRefresh: () => undefined,
      }),
    );
    const arSaJoined = arSaTexts.join("\n");
    expect(arSaJoined).toContain("بلاغات حوادث المحطة");
    expect(arSaJoined).toContain("بلاغان");
    expect(arSaTexts).toContain("بلاغان");
    expect(arSaJoined).toContain("تلف الطرد");
    expect(arSaJoined).toContain("مؤكد");
    expect(arSaJoined).toContain("المراجعة: قيد المراجعة · صورتا دليل");
    expect(arSaJoined).toContain("بانتظار التأكيد");
    expect(arSaJoined).toContain("صورة دليل واحدة");
    expect(arSaJoined).toContain("تحديث الحالة");
    // Excluding short hex IDs, zero Latin words appear in Arabic UI copy.
    const withoutHexIds = arSaTexts.map((v) => v.replace(/70000000|80000000/g, ""));
    expect(withoutHexIds.filter((v) => /[A-Za-z]{2,}/.test(v))).toEqual([]);

    const arAeJoined = collectNodeText(
      MobileV2StopIncidentHistorySection({
        theme: MOBILE_V2_THEMES.light,
        locale: "ar-AE",
        history: sampleHistory,
        onRefresh: () => undefined,
      }),
    ).join("\n");
    expect(arAeJoined).toContain("بلاغان");
    expect(arAeJoined.split("\n")).toContain("بلاغان");
    expect(arAeJoined).toContain("المراجعة: قيد المراجعة · صورتا دليل");
    expect(arAeJoined).not.toMatch(/[٠-٩]/);
  });

  test("never shows verified status when displayState is pending or error", () => {
    const { MobileV2StopIncidentHistorySection } = require(
      "../../../apps/fieldops/src/mobile-v2-stop-incident-history",
    ) as typeof import("../../../apps/fieldops/src/mobile-v2-stop-incident-history");

    const pendingStateText = collectNodeText(
      MobileV2StopIncidentHistorySection({
        theme: MOBILE_V2_THEMES.light,
        locale: "en-SA",
        history: { ...sampleHistory, displayState: "pending" },
        onRefresh: () => undefined,
      }),
    ).join("\n");
    expect(pendingStateText).not.toContain("Confirmed");
    expect(pendingStateText).toContain("Pending confirmation");

    const errorStateText = collectNodeText(
      MobileV2StopIncidentHistorySection({
        theme: MOBILE_V2_THEMES.light,
        locale: "en-SA",
        history: { ...sampleHistory, displayState: "error" },
        onRefresh: () => undefined,
      }),
    ).join("\n");
    expect(errorStateText).toContain(EN_STRINGS.incident.stopErrorNotice);
    expect(errorStateText).not.toContain("Confirmed");
  });

  test("formats localized stop incident labels and review statuses cleanly", () => {
    expect(formatMobileV2StopIncidentTypeLabel("incident", EN_STRINGS)).toBe("Route-stop incident");
    expect(formatMobileV2StopIncidentTypeLabel("incident", AR_STRINGS)).toBe("حادث في المحطة");
    expect(formatMobileV2StopIncidentReviewStatus("open", EN_STRINGS)).toBe("Open");
    expect(formatMobileV2StopIncidentReviewStatus("open", AR_STRINGS)).toBe("مفتوح");
    expect(formatMobileV2StopIncidentEvidenceCount(1, "ar-SA", AR_STRINGS)).toBe("صورة دليل واحدة");
    expect(
      formatMobileV2StopIncidentReviewLine(
        sampleHistory.items[0]!.proof!,
        "en-SA",
        EN_STRINGS,
      ),
    ).toBe("Review: In review · 2 evidence photos");
  });

  test("renders attached evidence count and stop history inside MobileV2IncidentSheet without hook errors", () => {
    const { MobileV2IncidentSheet } = require(
      "../../../apps/fieldops/src/mobile-v2-sheet-incident",
    ) as typeof import("../../../apps/fieldops/src/mobile-v2-sheet-incident");

    const stopTypes = mapRouteStopIncidentLookupToTypes([
      { value: "incident", label: "Incident", isDefault: true, sortOrder: 10 },
      { value: "package_damage", label: "Package damage", isDefault: false, sortOrder: 20 },
    ]);
    const tree = MobileV2IncidentSheet({
      theme: MOBILE_V2_THEMES.light,
      locale: "ar-SA",
      timeZone: "UTC",
      visible: true,
      onClose: () => undefined,
      types: stopTypes,
      selectedTypeId: "package_damage",
      photoCaptured: true,
      evidenceArtifacts: [
        {
          artifactId: ARTIFACT_1,
          storageKey: `${ORG_ID}/${STOP_A_ID}/incident-1.jpg`,
          mimeType: "image/jpeg",
          capturedAt: "2026-12-06T12:00:00Z",
        },
        {
          artifactId: ARTIFACT_2,
          storageKey: `${ORG_ID}/${STOP_A_ID}/incident-2.jpg`,
          mimeType: "image/jpeg",
          capturedAt: "2026-12-06T12:01:00Z",
        },
      ],
      maxEvidenceItems: 6,
      stopTrackingCode: "MX-991",
      stopIncidentHistory: sampleHistory,
      statement: "تلف في الطرد الخارجي",
      onSelectType: () => undefined,
      onTogglePhoto: () => undefined,
      onStatementChange: () => undefined,
      onSubmit: () => undefined,
    });
    const texts = collectNodeText(tree);
    const joined = texts.join("\n");
    expect(joined).toContain("تم إرفاق ٢ من ٦ صور");
    expect(joined).toContain("صورة الدليل ١");
    expect(joined).toContain("صورة الدليل ٢");
    expect(joined).toContain("تلف الطرد");
    expect(joined).toContain("حادث في المحطة");
    expect(joined).toContain("المحطة \u2068MX-991\u2069 · أرفق دليل الموقع وأكّد مع التوزيع");
  });
});
