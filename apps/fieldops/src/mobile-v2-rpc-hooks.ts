// Mobile V2 RPC hooks — @tanstack/react-query bindings against the
// resolve_fieldops_*_v1 aggregator RPCs shipped in Phases 0–6.
//
// Per AGENTS.md Mobile Field Ops Policy Contract, every list surface
// reads through resolver functions; this module is the canonical FE
// entrypoint. Each hook returns the typed envelope expected by the V2
// screens (tasks / pickups / trips / sortation / lookup / today /
// returns / hub-pickup / hold / cash-drop / wallet / eor).
//
// Hooks accept a typed fixture `fallback`. The fallback is a legitimate
// showcase/offline sample and is returned ONLY in preview mode
// (`supabase === null`) or when the resolver RPC is genuinely absent
// (`isMissingRpcError`). Against a live resolver the hooks map the real
// envelope honestly — a resolver-NULL business field degrades to a
// neutral empty/zero/null value, never to fixture business data.

import type { MobileV2PolicyItem } from "./mobile-v2-start-of-day";
import * as React from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationOptions,
  type UseMutationResult,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseExecutor } from "@masarx/auth/mobile";
import type { OutboxStore, RpcExecutor } from "@masarx/mobile-core";
import { clearDeadOutboxEntries, createFieldOpsOutboxEntryExecutor, FieldOpsOutboxRejection, isReportableOutboxEntry } from "./mobile-outbox-dead-clear";
import { createFieldOpsSyncScheduler } from "./mobile-fieldops-sync";
import { bufferMobileTelemetryEvent, flushFieldOpsMobileTelemetryEvents } from "./mobile-telemetry";
import {
  mobileV2BatchScopeFromPolicyContext,
  persistMobileV2BatchSnapshot,
  type MobileV2BatchCache,
} from "./mobile-fieldops-batch-storage";

import { readRpcErrorFields } from "./mobile-display-error";
import { createMobileV2RouteEta } from "./mobile-v2-tasks-views";
import { getStrings, resolveLocaleCode, type FieldOpsStrings } from "./i18n";
import { readTimeZone } from "./mobile-v2-reschedule-policy";

import {
  emitMobileV2TraceEvent,
  newMobileV2TraceContext,
} from "./mobile-v2-trace-context";
import {
  canRunMobileSync,
  resolveMobileSyncOutboxOptions,
  type MobileSyncPolicy,
  type MobileSyncTrigger,
} from "./mobile-sync-policy";

import {
  type MobileV2Pickup,
} from "./mobile-v2-pickups-screen";
import {
  type MobileV2Trip,
} from "./mobile-v2-trips-screen";
import {
  type MobileV2LookupRecord,
  type MobileV2LookupRecent,
} from "./mobile-v2-lookup-screen";
import {
  type MobileV2SortationBay,
  type MobileV2SortationInduction,
} from "./mobile-v2-sortation-screen";
import {
  type MobileV2WalletBalance,
  type MobileV2WalletBreakdownRow,
  type MobileV2WalletWithdrawal,
  type MobileV2WalletWeekBar,
} from "./mobile-v2-wallet-screen";
import {
  type MobileV2ReturnsRtoStop,
  type MobileV2ReturnsStop,
} from "./mobile-v2-returns-screen";
import {
  type MobileV2HubPickupQueueItem,
} from "./mobile-v2-hub-pickup-screen";
import {
  type MobileV2HoldItem,
} from "./mobile-v2-hold-queue-screen";
import {
  type MobileV2CashDropLastDrop,
} from "./mobile-v2-cash-drop-screen";
import {
  type MobileV2SettlementLedgerEnvelope,
  type MobileV2SettlementLedgerReadback,
  type MobileV2SettlementLedgerRow,
  type MobileV2SettlementLedgerSummary,
} from "./mobile-v2-settlements-screen";
import {
  type MobileV2EorChecklistItem,
  type MobileV2EorCash,
  type MobileV2EorSummary,
} from "./mobile-v2-eor-screen";
import {
  type MobileV2LoaderDriverQueueEntry,
  type MobileV2LoaderQuickAction,
} from "./mobile-v2-loader-today-screen";
import {
  type MobileV2RiderTicket,
} from "./mobile-v2-rider-today-screen";
import {
  type MobileV2SupervisorAction,
  type MobileV2SupervisorItem,
} from "./mobile-v2-supervisor-screen";
import {
  type MobileV2StopDetail,
  type MobileV2StopPaymentCollection,
} from "./mobile-v2-stop-screen";
import {
  type MobileV2RouteManifestSummary,
  type MobileV2RouteStop,
  type MobileV2RouteStopStatus,
} from "./mobile-v2-route-screen";
import {
  parseMobileV2NavigationPayload,
  type MobileV2NavigationSection,
} from "./mobile-v2-navigation";
import {
  parseMobileV2IncidentTypeList,
  type MobileV2IncidentType,
} from "./mobile-v2-incident-types";

/** Any schema: the live client is built with `db.schema` "api" (`createMobileClient`), not the default "public". */
export type MobileV2SupabaseClient = SupabaseClient<any, any, any, any, any>;

export interface MobileV2CashDropEnvelope {
  readonly expectedSar: number;
  readonly expectedCurrency?: string | null;
  readonly routeCashTotals?: ReadonlyArray<{ readonly currency: string | null; readonly collectedAmount: number }>;
  readonly safeLocation: string;
  readonly lastDrop?: MobileV2CashDropLastDrop | null;
}

/** End-of-day reconciliation inputs from the route resolver. */
export interface MobileV2EorRecon {
  /** Parcels handled this shift (delivered + failed + returned). */
  readonly parcelsCount: number;
  /** Parcels that did not reconcile (mis-scan / missing). */
  readonly mismatchCount: number;
  /** COD cash the driver declares handing back. */
  readonly cashDeclared: number;
  /** COD cash the hub desk counted. */
  readonly cashCounted: number;
  readonly cashByCurrency?: ReadonlyArray<MobileV2EorCash> | null;
  readonly legacyCashCounted?: number;
  /** Wallet posting status string for the recon row. */
  readonly walletStatus: string;
  /** Backend route run that supplied these inputs, when available. */
  readonly routeRunId?: string;
}

export interface MobileV2EorLastRecon {
  readonly decisionLogId: string;
  readonly state: string;
  readonly routeRunId?: string;
  readonly parcelsCount: number;
  readonly mismatchCount: number;
  readonly cashDeclared: number;
  readonly cashCounted: number;
  readonly cashVariance: number;
  readonly cashByCurrency?: ReadonlyArray<MobileV2EorCash> | null;
  readonly legacyCashCounted?: number;
  readonly walletStatus: string;
  readonly submittedAt: string | null;
}

export interface MobileV2EorEnvelope {
  readonly summary: MobileV2EorSummary;
  readonly checklist: ReadonlyArray<MobileV2EorChecklistItem>;
  readonly performanceNote: string | null;
  /**
   * Route id label for the EOR app-bar subtitle. `resolve_fieldops_eor_v1`
   * does not surface a route label, so in the production native shell
   * this honestly degrades to "" (the app-bar then renders the live
   * summary alone). A non-empty value is the preview showcase sample.
   */
  readonly routeLabel: string;
  /** End-of-day reconciliation inputs for submit_fieldops_eod_recon_v1. */
  readonly recon: MobileV2EorRecon | null;
  /** Latest backend-confirmed EOD reconciliation submitted by this device/user. */
  readonly lastRecon: MobileV2EorLastRecon | null;
}

/** Loader-home aggregator envelope (resolve_fieldops_loader_today_v1). */
export interface MobileV2LoaderTodayEnvelope {
  /** Loader's display name for the "Hello, <name>" app-bar title. */
  readonly greetingName: string;
  readonly activeOpsSessionId: string;
  readonly waveLabel: string;
  /** Active bay id the loader is working — induction writes target this. */
  readonly bay: string;
  /** Active route label surfaced in the loader scan context chips. */
  readonly routeLabel: string;
  readonly cutOff: string;
  readonly coldChainCount: number;
  readonly liveRoutes: number;
  readonly totalParcels: number;
  readonly scannedParcels: number;
  readonly driversWaiting: number;
  /** Row-defined tiles. `null`: the live tile list is missing or malformed (#600 error state). */
  readonly quickActions: ReadonlyArray<MobileV2LoaderQuickAction> | null;
  readonly drivers: ReadonlyArray<MobileV2LoaderDriverQueueEntry>;
}

/** Rider-home aggregator envelope (resolve_fieldops_rider_today_v1). */
export interface MobileV2RiderTodayEnvelope {
  readonly greetingName: string;
  readonly employeeId: string;
  readonly online: boolean;
  readonly earningsToday: number;
  readonly tripsCompleted: number;
  readonly rating: number;
  readonly shiftDuration: string;
  readonly currency: string | null;
  readonly active: MobileV2RiderTicket | null;
  readonly upcoming: ReadonlyArray<MobileV2RiderTicket>;
}

/** Supervisor-queue aggregator envelope (resolve_fieldops_supervisor_queue_v1). */
export interface MobileV2SupervisorQueueEnvelope {
  readonly supervisorName: string;
  readonly queue: ReadonlyArray<MobileV2SupervisorItem>;
  readonly activeId: string;
  readonly canDecide: boolean;
}

export interface MobileV2IncidentReadback {
  readonly incidentId: string;
  readonly decisionLogId: string;
  readonly typeId: string;
  readonly severity: string;
  readonly statement: string | null;
  readonly stopId: string | null;
  readonly photoPath: string | null;
  readonly submittedAt: string | null;
}

export interface MobileV2OnboardingDocReadback {
  readonly docId: string;
  readonly docKey: string;
  readonly status: string;
  readonly state: string;
  readonly decisionLogId: string;
  readonly storagePath: string | null;
  readonly correlationId: string | null;
  readonly submittedAt: string | null;
  /** What the person who refused the paper wrote. */
  readonly reviewReason?: string | null;
}

export interface MobileV2OnboardingVehicleReadback {
  readonly vehicleId: string;
  readonly plate: string;
  readonly vin: string;
  readonly year: string;
  readonly model: string;
  readonly status: string;
  readonly state: string;
  readonly decisionLogId: string;
  readonly istimaraPath: string | null;
  readonly correlationId: string | null;
  readonly submittedAt: string | null;
  readonly reviewReason?: string | null;
}

export interface MobileV2OnboardingVehiclePhotosReadback {
  readonly photoSetId: string;
  readonly anglePaths: Readonly<Record<string, string>>;
  readonly capturedAngleIds: ReadonlyArray<string>;
  readonly photoCount: number;
  readonly state: string;
  readonly decisionLogId: string;
  readonly correlationId: string | null;
  readonly submittedAt: string | null;
}

export interface MobileV2OnboardingCleaningReadback {
  readonly checkId: string;
  readonly checkedIds: ReadonlyArray<string>;
  readonly itemCount: number;
  readonly photoPath: string | null;
  readonly state: string;
  readonly decisionLogId: string;
  readonly correlationId: string | null;
  readonly submittedAt: string | null;
}

export interface MobileV2OnboardingPreShiftReadback {
  readonly passId: string;
  readonly shiftId: string;
  readonly healthOk: boolean;
  readonly state: string;
  readonly decisionLogId: string;
  readonly correlationId: string | null;
  readonly submittedAt: string | null;
}

export interface MobileV2OnboardingPolicy {
  readonly photoCadenceHours: number;
  readonly cleaningCadenceHours: number;
  readonly healthAttestation: boolean;
  readonly requiredDocuments: ReadonlyArray<string>;
  readonly vehiclePhotoAngles: ReadonlyArray<string>;
  readonly cleaningItems: ReadonlyArray<MobileV2PolicyItem>;
  /** Vehicle and safety checks to tick before the pre-shift gate clears. */
  readonly checklistItems: ReadonlyArray<MobileV2PolicyItem>;
}

export interface MobileV2OnboardingRequirements {
  readonly docsUploadedCount: number;
  readonly requiredDocumentsCount: number;
  readonly requiredDocumentsSatisfiedCount: number;
  readonly docsComplete: boolean;
  readonly vehicleSubmitted: boolean;
  readonly vehiclePhotosSubmitted: boolean;
  readonly requiredVehiclePhotoCount: number;
  readonly cleaningAttested: boolean;
  readonly preShiftCleared: boolean;
  readonly cleaningRequired: boolean;
}

export interface MobileV2OnboardingReadbackEnvelope {
  readonly activeRole: string;
  readonly organizationId: string | null;
  readonly userId: string | null;
  readonly shiftId: string | null;
  readonly documents: ReadonlyArray<MobileV2OnboardingDocReadback>;
  readonly latestDoc: MobileV2OnboardingDocReadback | null;
  readonly latestVehicle: MobileV2OnboardingVehicleReadback | null;
  readonly latestVehiclePhotos: MobileV2OnboardingVehiclePhotosReadback | null;
  readonly latestCleaning: MobileV2OnboardingCleaningReadback | null;
  readonly latestPreShift: MobileV2OnboardingPreShiftReadback | null;
  readonly policy: MobileV2OnboardingPolicy;
  readonly requirements: MobileV2OnboardingRequirements;
}

/**
 * Shell-chrome identity envelope (resolve_fieldops_profile_v1) — the
 * driver / loader / rider name + badge rendered in the drawer header and
 * More screen. Engineering re-audit E3: this replaced a hardcoded
 * `MOBILE_V2_PREVIEW_USER` fixture in the production native shell.
 */
export interface MobileV2ProfileEnvelope {
  readonly name: string;
  readonly badge: string;
  readonly currency?: string;
}
import {
  deriveMobileV2TaskCodCurrency,
  parseMobileV2StopCloseout,
  parseMobileV2TaskList,
  type MobileV2Task,
} from "./mobile-v2-tasks-types";
import type { MobileV2TodaySummary } from "./mobile-v2-today-screen";
import { MOBILE_V2_LEGACY_WALLET_CURRENCY, formatMobileV2Number, totalMobileV2CodByCurrency } from "./mobile-v2-ops-helpers";
import { readMobileV2PolicyContextId } from "./mobile-v2-pod-artifacts";
import { storableReceivingRefusal } from "./mobile-receiving-refusal";
import { storableRouteLoadRefusal } from "./mobile-route-load-refusal";

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export type MobileV2Role = "driver" | "loader" | "rider" | "supervisor";

const MOBILE_V2_ROLE_KEYS: ReadonlySet<string> = new Set([
  "driver",
  "loader",
  "rider",
  "supervisor",
]);

export interface MobileV2ActiveRoleEnvelope {
  readonly activeRole: MobileV2Role;
  readonly assignedRoles: ReadonlyArray<MobileV2Role>;
  readonly organizationId?: string | null;
  readonly switchedAt?: string | null;
}

export function normalizeMobileV2Role(value: unknown): MobileV2Role | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return MOBILE_V2_ROLE_KEYS.has(normalized) ? (normalized as MobileV2Role) : null;
}

function normalizeMobileV2RoleList(value: unknown): ReadonlyArray<MobileV2Role> {
  if (!Array.isArray(value)) return [];
  const seen = new Set<MobileV2Role>();
  for (const item of value) {
    const role = normalizeMobileV2Role(item);
    if (role !== null) seen.add(role);
  }
  return Object.freeze([...seen]);
}

export function parseMobileV2ActiveRoleEnvelope(
  raw: unknown,
  fallbackRole: MobileV2Role,
): MobileV2ActiveRoleEnvelope {
  const record = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const assignedRoles = normalizeMobileV2RoleList(record.assigned_roles);
  const activeRole =
    normalizeMobileV2Role(record.active_role) ??
    (assignedRoles.includes(fallbackRole) || assignedRoles.length === 0 ? fallbackRole : assignedRoles[0]);
  const roles = assignedRoles.length > 0 ? assignedRoles : Object.freeze([activeRole]);
  return Object.freeze({
    activeRole,
    assignedRoles: roles,
    organizationId:
      typeof record.organization_id === "string" && record.organization_id.trim() !== ""
        ? record.organization_id
        : null,
    switchedAt:
      typeof record.switched_at === "string" && record.switched_at.trim() !== ""
        ? record.switched_at
        : null,
  });
}

/**
 * Optional outbox handle injected via context. When provided, mutation
 * hooks call `enqueue(rpc, args)` after a retryable network failure so
 * the work survives connectivity loss. The mutation still throws so the
 * UI surfaces the failure; the outbox drains on a separate channel
 * (`useMobileV2OutboxDrainer`) when the network recovers.
 *
 * Audit fix (2026-05-13 engineering/security P0 #2): V2 mutation hooks
 * previously threw on RPC failure with no offline-outbox enqueue,
 * violating AGENTS.md "offline-first explicit" contract. Drivers
 * losing connectivity mid-flow (proof submit, hold decision, cash
 * drop, KYC upload, EOD recon, reschedule, reassign) lost their work.
 */
export type MobileV2OutboxTransport = "rpc" | "edge";

export interface MobileV2OutboxHandle {
  readonly enqueue: (
    input: { id?: string; rpc: string; args: Record<string, unknown>; transport?: MobileV2OutboxTransport },
  ) => Promise<unknown>;
  readonly get?: (id: string) => Promise<MobileV2OutboxEntryView | null>;
  /** The stored entries, for a screen that shows what is still waiting to be sent. */
  readonly list?: MobileV2OutboxDrainBundle["list"];
}

export interface MobileV2RpcContext {
  /** Active supabase client (createMobileClient output). May be null while booting. */
  readonly supabase: MobileV2SupabaseClient | null;
  /** Active role for role-aware aggregators. */
  readonly activeRole: MobileV2Role;
  /**
   * True once the live shell's active role has settled from the server
   * (`auth_get_active_role_v1`). Defaults to true when omitted so standalone
   * hooks and unit tests remain unaffected; `MobileV2NativeShell` sets it to
   * false until `auth_get_active_role_v1` settles so driver-only RPCs never
   * fire prematurely for a supervisor session.
   */
  readonly activeRoleResolved?: boolean;
  /**
   * Optional live reader for callers whose query closure outlives a render
   * (e.g. fixed-key inbox queries refetched right after auth_get_active_role_v1
   * settles).
   */
  readonly readActiveRoleState?: () => {
    readonly activeRole: MobileV2Role;
    readonly activeRoleResolved: boolean;
  };
  /** Optional policy resolver context (passed verbatim to each RPC). */
  readonly policyContext?: Record<string, unknown>;
  /**
   * Optional offline outbox. When supplied, mutation hooks enqueue
   * retryable network failures so the work can be replayed by a
   * drainer worker after connectivity returns. Production native
   * shell wires this from `createSqliteOutboxStore` in `App.tsx`;
   * gallery preview omits it (preview mode short-circuits before
   * any RPC call anyway).
   */
  readonly outbox?: MobileV2OutboxHandle;
  /**
   * Adds the device attestation envelope that the tenant's
   * mobile_attestation_policy requires for this RPC (#989). Returns the
   * params unchanged when the policy does not cover it. The native shell
   * wires it; preview and gallery omit it.
   */
  readonly attestRpc?: MobileV2AttestRpc;
  /**
   * #990: resolves the tenant's mobile_sync_policy through the shared
   * FieldOps policy reader so automatic reconnect drains and manual sync
   * follow the same policy contract as the older shell.
   */
  readonly readSyncPolicy?: MobileV2ReadSyncPolicy;
  /**
   * #991: optional observer invoked after an outbox entry replays and succeeds
   * so incident receipts persist server-accepted readbacks on both automatic
   * reconnect drains and manual syncs.
   */
  readonly onOutboxEntrySucceeded?: (
    entry: MobileV2OutboxEntryView,
    result: unknown,
  ) => Promise<void>;
  /**
   * #1030: the device store that keeps the last good lookup lists, so a
   * proof opened offline still offers the handover modes. The native shell
   * wires the app's cache store; preview and gallery omit it.
   */
  readonly lookupCache?: MobileV2LookupCache;
  /** One-write snapshots for route, hub pickup and manifest reads. */
  readonly batchCache?: MobileV2BatchCache;
}

/** The two calls the lookup cache needs from the app's key-value store. */
export interface MobileV2LookupCache {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}

export type MobileV2AttestRpc = (
  rpc: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type MobileV2ReadSyncPolicy = () => Promise<MobileSyncPolicy>;

/** Attests params for V2 calls that use the raw client instead of callRpc. */
export async function withMobileV2Attestation(
  ctx: Pick<MobileV2RpcContext, "attestRpc">,
  rpc: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return ctx.attestRpc === undefined ? params : ctx.attestRpc(rpc, params);
}

const MobileV2RpcContextValue = React.createContext<MobileV2RpcContext | null>(null);

export interface MobileV2RpcProviderProps {
  readonly value: MobileV2RpcContext;
  readonly children: React.ReactNode;
}

export function MobileV2RpcProvider(props: MobileV2RpcProviderProps): React.ReactElement {
  return React.createElement(
    MobileV2RpcContextValue.Provider,
    { value: props.value },
    props.children,
  );
}

export function useMobileV2Rpc(): MobileV2RpcContext {
  const ctx = React.useContext(MobileV2RpcContextValue);
  if (ctx === null) {
    throw new Error(
      "useMobileV2Rpc must be used inside <MobileV2RpcProvider value={{ supabase, activeRole, ... }}>",
    );
  }
  return ctx;
}

export function useFieldopsActiveRoleRpc(): UseQueryResult<MobileV2ActiveRoleEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  const fallback = React.useMemo(
    () => parseMobileV2ActiveRoleEnvelope(null, ctx.activeRole),
    [ctx.activeRole],
  );
  const previewMode = isPreviewMode(ctx.supabase);
  return useQuery<MobileV2ActiveRoleEnvelope, Error>({
    queryKey: ["mobile-v2", "active-role", ctx.activeRole],
    queryFn: async () => {
      if (previewMode) return fallback;
      const client = getMobileV2SupabaseSchemaClient(ctx.supabase, "api");
      const { data, error } = await client.rpc("auth_get_active_role_v1", {});
      if (error !== null && error !== undefined) {
        throw new Error(`mobile_v2_rpc:auth_get_active_role_v1 failed - ${error.message ?? "unknown"}`);
      }
      return parseMobileV2ActiveRoleEnvelope(data, ctx.activeRole);
    },
    placeholderData: fallback,
    staleTime: previewMode ? Infinity : 0,
  });
}

export function useFieldopsSetActiveRoleMutation(
  options?: UseMutationOptions<MobileV2ActiveRoleEnvelope, Error, MobileV2Role>,
): UseMutationResult<MobileV2ActiveRoleEnvelope, Error, MobileV2Role> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2ActiveRoleEnvelope, Error, MobileV2Role>({
    ...(options ?? {}),
    mutationFn: async (role) => {
      if (isPreviewMode(ctx.supabase)) {
        return parseMobileV2ActiveRoleEnvelope(
          { active_role: role, assigned_roles: [role] },
          role,
        );
      }
      const client = getMobileV2SupabaseSchemaClient(ctx.supabase, "api");
      const { data, error } = await client.rpc("auth_set_active_role_v1", {
        p_role_key: role,
      });
      if (error !== null && error !== undefined) {
        throw new Error(`mobile_v2_rpc:auth_set_active_role_v1 failed - ${error.message ?? "unknown"}`);
      }
      return parseMobileV2ActiveRoleEnvelope(data, role);
    },
  });
}

// ---------------------------------------------------------------------------
// Internal: thin RPC caller
// ---------------------------------------------------------------------------

interface RpcCallInput<TParams extends Record<string, unknown>> {
  readonly supabase: MobileV2SupabaseClient | null;
  readonly name: string;
  readonly params: TParams;
  readonly schema?: "public" | "api";
  readonly attestRpc?: MobileV2AttestRpc;
}

export type MobileV2SupabaseSchemaClient = Pick<
  MobileV2SupabaseClient,
  "rpc"
>;

export function getMobileV2SupabaseSchemaClient(
  supabase: MobileV2SupabaseClient,
  schema: "public" | "api",
): MobileV2SupabaseSchemaClient {
  if (schema === "public") return supabase;
  const schemaClientFactory = (supabase as unknown as {
    schema?: (s: "api") => MobileV2SupabaseSchemaClient;
  }).schema;
  if (typeof schemaClientFactory !== "function") {
    throw new Error("Mobile V2 API RPCs require a Supabase client with schema('api') support.");
  }
  return schemaClientFactory.call(supabase, schema);
}

export function isMobileV2RpcAccessDenied(error: unknown): boolean {
  return readRpcErrorFields(error).code === "42501";
}

/**
 * The role-switch failure body in the display language (#2300). `ui_set_fieldops_active_role_v1` raises 42501 for
 * a missing tenant context, a device that is not active and owned, and a role that is not eligible, with no other
 * field to tell them apart, so every 42501 reads one body true for all three. Anything else reads a catalog retry
 * line. Never the server text, RPC name or code.
 */
export function formatFieldOpsRoleSwitchFailure(error: unknown, strings: Pick<FieldOpsStrings, "more">): string {
  return isMobileV2RpcAccessDenied(error) ? strings.more.roleSwitchDeniedBody : strings.more.roleSwitchFailedBody;
}

export async function callRpc<TParams extends Record<string, unknown>>(
  input: RpcCallInput<TParams>,
): Promise<unknown> {
  if (input.supabase === null) {
    throw new Error(`mobile_v2_rpc:${input.name} requires a connected supabase client`);
  }
  // Trace-context per call. supabase-js v2 has no per-rpc HTTP header hook,
  // so we publish via two channels:
  //   - mutation hooks pass p_idempotency_key in the body; the server side
  //     maps that to decision_log.correlation_id (see
  //     202605120300_fieldops_mobile_v2_write_rpcs_pack_v1.sql:245).
  //   - rpc.start / rpc.end events into the local log stream so external
  //     aggregators can group by traceId across surfaces.
  const trace = newMobileV2TraceContext();
  const startedAt = typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
  emitMobileV2TraceEvent("rpc.start", {
    rpc: input.name,
    schema: input.schema ?? "public",
    correlationId: trace.correlationId,
    traceparent: trace.traceparent,
  });
  const schema = input.schema ?? "public";
  // supabase-js exposes the schema-scoped client via .schema(...) which
  // returns a typed builder; .rpc() is the universal entry point either way.
  const client = getMobileV2SupabaseSchemaClient(input.supabase, schema);
  let params: Record<string, unknown> = input.params;
  try {
    params = await withMobileV2Attestation(input, input.name, input.params);
  } catch (attestError) {
    const { code, message } = readRpcErrorFields(attestError);
    const text = message || "unknown";
    emitMobileV2TraceEvent("rpc.error", {
      rpc: input.name,
      correlationId: trace.correlationId,
      durationMs: 0,
      message: code === "42501" ? code : text,
    });
    throw Object.assign(new Error(`mobile_v2_rpc:${input.name} attestation failed — ${text}`), { code });
  }
  const { data, error, status } = await client.rpc(input.name, params);
  const durationMs =
    (typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now()) - startedAt;
  if (error !== null && error !== undefined) {
    emitMobileV2TraceEvent("rpc.error", {
      rpc: input.name,
      correlationId: trace.correlationId,
      durationMs: Math.round(durationMs),
      message: error.code === "42501" ? error.code : error.message ?? "unknown",
    });
    throw Object.assign(new Error(`mobile_v2_rpc:${input.name} failed — ${error.message ?? "unknown"}`), {
      code: error.code,
      details: error.details,
      status,
    });
  }
  emitMobileV2TraceEvent("rpc.end", {
    rpc: input.name,
    correlationId: trace.correlationId,
    durationMs: Math.round(durationMs),
    ok: true,
  });
  return data;
}

function rpcFailureText(error: unknown, message: string | undefined): string {
  const text = typeof error === "string" ? error : message ?? "";
  return text.replace(/^(?:mobile_v2_rpc:\S+ )?failed — /, "").trim();
}

/**
 * True when an RPC error is a "function does not exist" failure — i.e.
 * the resolver has not been migrated onto the connected database yet.
 * PostgREST returns code `PGRST202` with a "Could not find the
 * function" / "schema cache" message for an unknown RPC, and Postgres
 * surfaces a true missing-function as `42883`.
 *
 * Engineering re-audit E1: the loader / rider / supervisor role-home
 * hooks called resolver RPCs that did not exist in any migration. In
 * production that threw → react-query `isError` → a permanent
 * "Couldn't reach the server" card. The role-home hooks now use this
 * classifier to degrade to the typed fixture fallback ONLY for a
 * genuinely-absent resolver (so a not-yet-migrated DB still renders an
 * honest screen), while every other failure — RLS denial, network
 * fault, shape drift — still surfaces as an error. It is never used to
 * mask a live RLS / connectivity problem behind fixture-as-live data.
 */
export function isMissingRpcError(error: unknown, requestedRpc?: string): boolean {
  const { code, message } = readRpcErrorFields(error);
  const text = rpcFailureText(error, message);
  if (code === "PGRST202") return true;
  if (code && code !== "42883") return false;
  if (!code && /^(?:PGRST202\b|could not find the function\b.*schema cache)/i.test(text)) return true;

  // 42883 also covers operators and functions invoked inside a live resolver.
  // Match the missing function, never the caller's name in the wrapper prefix.
  const missing = /^(?:42883:\s*)?function\s+([\w.]+)\s*\([^)]*\)\s+does not exist\b/i.exec(text);
  if (!missing || !requestedRpc) return false;
  return missing[1] === requestedRpc || missing[1] === requestedRpc.split(".").at(-1);
}

/**
 * Classify whether an RPC error is retryable. Retryable failures are
 * network/transport faults — connectivity loss, timeouts, transient
 * gateway errors — that may succeed if replayed later. Non-retryable
 * failures are deterministic — RLS denials (42501), validation errors
 * (22xxx), authorization failures, schema drift, business-rule
 * rejections — that will recur on every replay and must surface to
 * the user instead of being silently queued.
 *
 * The classifier uses structured codes and HTTP statuses when present.
 * Transport failures can also carry only a message, such as
 * `TypeError: Network request failed` or `AbortError`. We err on the
 * side of "retryable" for ambiguous cases
 * because the cost of an extra outbox replay is small (idempotency
 * keys dedupe at the DB), while the cost of dropping a driver's work
 * on a transient hiccup is high.
 */
const HUB_PICKUP_RELEASE_RPC = "release_fieldops_hub_pickup_v1";
const DETERMINISTIC_SQLSTATE = /^(?:42|22|23|28|P0)[A-Z0-9]{3}$/;

function retryableHttpStatus(status: unknown): boolean | undefined {
  const value = typeof status === "string" && /^[45]\d{2}$/.test(status) ? Number(status) : status;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 400 || value >= 600) return undefined;
  return value === 429 || value >= 500;
}

export function isRetryableRpcError(error: unknown, responseStatus?: number): boolean {
  if (!error) return false;
  if (isMobileV2StopParcelScanReadbackError(error)) return false;
  const { code, message: objectMessage } = readRpcErrorFields(error);
  // PostgREST returns status alongside error. Edge errors and callRpc carry it on the error.
  const status = responseStatus ?? (error as { status?: unknown }).status;
  const http = retryableHttpStatus(status) ?? retryableHttpStatus(code?.replace(/^PT/, ""));
  if (http !== undefined) return http;
  if (code && (DETERMINISTIC_SQLSTATE.test(code) || code === "PGRST202")) return false;
  // Connection failures, transaction rollbacks and temporarily unavailable resources.
  if (code && /^(?:08|40|53)[A-Z0-9]{3}$/.test(code)) return true;

  const message = rpcFailureText(error, objectMessage);
  // A stop number or a count in prose is not an HTTP status.
  const sqlState = /^([A-Z0-9]{5}):/.exec(message)?.[1];
  if (sqlState && DETERMINISTIC_SQLSTATE.test(sqlState)) return false;
  const httpMessage = /^HTTP(?:\/\d(?:\.\d)?)?\s+([45]\d{2})\b/i.exec(message)
    ?? /^([45]\d{2})\s+(?:Bad Request|Unauthorized|Forbidden|Not Found|Conflict|Too Many Requests|Service Unavailable)\b/i.exec(message);
  if (httpMessage) return retryableHttpStatus(httpMessage[1]) ?? true;

  const lc = message.toLowerCase();
  // Network / transport faults — retry.
  if (
    lc.includes("network request failed") ||
    lc.includes("failed to fetch") ||
    lc.includes("aborterror") ||
    lc.includes("timeout") ||
    lc.includes("timed out") ||
    lc.includes("etimedout") ||
    lc.includes("econnreset") ||
    lc.includes("econnrefused") ||
    lc.includes("enetunreach") ||
    lc.includes("ehostunreach") ||
    lc.includes("offline")
  ) {
    return true;
  }
  // Deterministic business-rule failures. These are usually raised by
  // workflow/RPC guards without a SQLSTATE in the client-facing message.
  if (
    lc.includes("mobile v2 api rpcs require a supabase client with schema('api') support") ||
    lc.includes("unsupported outbox transport") ||
    lc.includes("terminal state") ||
    lc.includes("already terminal") ||
    lc.includes("already completed") ||
    lc.includes("already done") ||
    lc.includes("route_stop_execute task required")
  ) {
    return false;
  }
  // Default: retry. The DB-side idempotency key dedupes any duplicate
  // success path; the worst case is one extra no-op RPC.
  return true;
}

/**
 * Wraps `callRpc` with offline-outbox semantics. On retryable network
 * failure, enqueues `{ rpc, args }` to the injected outbox (if any)
 * before re-throwing so the mutation surface still surfaces the
 * failure. Non-retryable failures (RLS denial, validation, etc.)
 * skip the enqueue — they would never succeed on replay.
 *
 * The enqueue is awaited before the failure is re-thrown so the work
 * is durably queued even if the JS context is torn down immediately
 * after. Idempotency keys in `args.p_idempotency_key` make replay safe.
 *
 * Exported for integration testing — `mobile-v2-rpc-outbox-chain.test.ts`
 * drives the offline-enqueue / deterministic-no-enqueue / drain-replay
 * chain directly through this wrapper (rendering the RN hooks in root
 * Jest is not possible: the Expo app pins React 19 while the root test
 * env runs React 18).
 */
const queuedOfflineErrors = new WeakSet<object>();

/** True when the server refused the call because this auth session was ended elsewhere (`PT401`). */
export function isRevokedSessionRpcError(error: unknown): boolean {
  return readRpcErrorFields(error).code === "PT401";
}

/** True when the failed write is stored on the phone and will be sent again when it is online. */
export function isMobileV2WriteQueued(error: unknown): boolean {
  return typeof error === "object" && error !== null && queuedOfflineErrors.has(error);
}

function isDriverRoleSettledForRpc(
  ctx: Pick<MobileV2RpcContext, "supabase" | "activeRole" | "activeRoleResolved" | "readActiveRoleState">,
): boolean {
  if (isPreviewMode(ctx.supabase)) return true;
  const live = ctx.readActiveRoleState?.();
  const resolved = live !== undefined ? live.activeRoleResolved : ctx.activeRoleResolved !== false;
  const role = live !== undefined ? live.activeRole : ctx.activeRole;
  return resolved && role !== "supervisor";
}

export async function callRpcOrEnqueue(
  ctx: MobileV2RpcContext,
  rpcName: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  // Inbox reads are driver-facing. Supervisors (and unsettled live shells
  // waiting for auth_get_active_role_v1) must never reach the driver inbox
  // RPC, which otherwise responds with a noisy 42501 on every shell mount.
  if (
    !isDriverRoleSettledForRpc(ctx) &&
    (rpcName === "read_fieldops_inbox_v1" || rpcName === "mark_fieldops_inbox_read_v1")
  ) {
    throw Object.assign(
      new Error(
        ctx.activeRoleResolved === false
          ? `mobile_v2_rpc:${rpcName} waiting for active role resolution`
          : `mobile_v2_rpc:${rpcName} disabled for role supervisor`,
      ),
      { code: "ROLE_DISABLED" },
    );
  }
  const outbox = ctx.outbox;
  try {
    return await callRpc({
      supabase: ctx.supabase,
      schema: "api",
      name: rpcName,
      params,
      attestRpc: ctx.attestRpc,
    });
  } catch (error) {
    if (
      rpcName !== HUB_PICKUP_RELEASE_RPC &&
      outbox !== undefined &&
      (isRetryableRpcError(error) || isRevokedSessionRpcError(error))
    ) {
      // Await the enqueue so the work is durably queued BEFORE the
      // failure surfaces to the caller. A crash / RN context teardown
      // in the window between RPC failure and enqueue must never lose
      // a driver's write (AGENTS.md offline-first contract). The outbox
      // write is a cheap local KV/SQLite insert; an outbox failure is
      // logged but never masks the original RPC error.
      try {
        await outbox.enqueue({ rpc: rpcName, args: params });
        void bufferMobileTelemetryEvent({
          event_type: "mobile.outbox",
          captured_at: new Date().toISOString(),
          metadata: { source: "rpc", status: "queued" },
          network_state: "offline",
          offline: true,
          outbox_state: "pending",
        }).catch(() => undefined);
        if (typeof error === "object" && error !== null) queuedOfflineErrors.add(error);
        emitMobileV2TraceEvent("rpc.outbox.enqueued", { rpc: rpcName });
      } catch (enqueueError) {
        emitMobileV2TraceEvent("rpc.outbox.enqueue_failed", {
          rpc: rpcName,
          message:
            enqueueError instanceof Error
              ? enqueueError.message
              : String(enqueueError),
        });
      }
    }
    throw error;
  }
}

/**
 * Drain the outbox by replaying queued RPCs through the active
 * supabase client. Called by `useMobileV2OutboxDrainer` on
 * connectivity restore and on a low-frequency tick. The drainer
 * relies on the outbox's own backoff + idempotency-key semantics
 * (see `packages/mobile-core/src/outbox.ts`) so duplicates are
 * server-side no-ops.
 *
 * The caller is expected to supply the full outbox bundle (not just
 * `enqueue`) when they want drain functionality. `MobileV2OutboxHandle`
 * deliberately exposes only `enqueue` because most mutation surfaces
 * never need to read or replay — they only ever enqueue.
 */
/**
 * A single outbox entry as exposed for observability surfaces (the
 * Mobile V2 More screen's outbox panel). A structural subset of
 * `packages/mobile-core` `OutboxEntry` — kept minimal so this module
 * does not depend on the mobile-core package types.
 */
export interface MobileV2OutboxEntryView {
  readonly id: string;
  readonly rpc: string;
  readonly transport?: MobileV2OutboxTransport;
  readonly args?: Record<string, unknown>;
  readonly status: "queued" | "in_flight" | "succeeded" | "failed" | "dead";
  readonly created_at: string;
  readonly attempt_count?: number;
  readonly last_error?: string | null;
  readonly owner_user_id?: string | null;
}

export interface MobileV2OutboxDrainBundle extends MobileV2OutboxHandle {
  readonly sync: (
    executor: (
      rpc: string,
      args: Record<string, unknown>,
      transport?: MobileV2OutboxTransport,
    ) => Promise<unknown>,
    options?: {
      limit?: number;
      force?: boolean;
      shouldRetry?: (error: unknown) => boolean;
      executeEntry?: (entry: MobileV2OutboxEntryView, executor: RpcExecutor) => Promise<unknown>;
      onSucceeded?: (entry: MobileV2OutboxEntryView, result: unknown) => Promise<void>;
      backoff?: { base: number; max: number };
      maxAttempts?: number;
    },
  ) => Promise<MobileV2OutboxDrainResult>;
  readonly countPending: () => Promise<number>;
  /**
   * Optional entry listing for observability UIs. The production native
   * outbox (`packages/mobile-core` `createOutbox`) supplies it; callers
   * that omit it (gallery preview) simply get no live entry list.
   */
  readonly list?: (params?: {
    status?: Array<MobileV2OutboxEntryView["status"]>;
    limit?: number;
  }) => Promise<ReadonlyArray<MobileV2OutboxEntryView>>;
}

export interface MobileV2OutboxDrainResult {
  readonly attempted: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly dead: number;
  /** True when the resolved tenant mobile_sync_policy disallowed this drain. */
  readonly skippedByPolicy?: boolean;
}

export async function drainMobileV2Outbox(params: {
  readonly supabase: MobileV2SupabaseClient | null;
  readonly outbox: MobileV2OutboxDrainBundle;
  readonly deviceId?: string | null;
  readonly limit?: number;
  readonly force?: boolean;
  /** Re-attests each replayed write: challenges are single-use and short-lived, so queued args never carry one. */
  readonly attestRpc?: MobileV2AttestRpc;
  readonly onSucceeded?: (entry: MobileV2OutboxEntryView, result: unknown) => Promise<void>;
  /** #990: what initiated this drain; defaults to "manual" when force=true, else "auto". */
  readonly trigger?: MobileSyncTrigger;
  /** #990: pre-resolved tenant mobile_sync_policy (skips calling readSyncPolicy when supplied). */
  readonly syncPolicy?: MobileSyncPolicy;
  /** #990: shared policy reader invoked before draining when syncPolicy is omitted. Errors propagate (fail-closed). */
  readonly readSyncPolicy?: MobileV2ReadSyncPolicy;
}): Promise<MobileV2OutboxDrainResult> {
  const { supabase, outbox, limit, force, attestRpc, onSucceeded, syncPolicy, readSyncPolicy } = params;
  if (supabase === null) {
    // No client — drain is impossible. Caller should re-invoke once
    // the client is connected.
    return { attempted: 0, succeeded: 0, failed: 0, dead: 0 };
  }
  const trigger: MobileSyncTrigger = params.trigger ?? (force === true ? "manual" : "auto");
  let resolvedPolicy: MobileSyncPolicy | undefined = syncPolicy;
  if (resolvedPolicy === undefined && readSyncPolicy !== undefined) {
    try {
      resolvedPolicy = await readSyncPolicy();
    } catch (error) {
      emitMobileV2TraceEvent("rpc.outbox.drain.policy_error", {
        trigger,
        message: readRpcErrorFields(error).message ?? String(error),
      });
      throw error;
    }
  }
  if (resolvedPolicy !== undefined && !canRunMobileSync(resolvedPolicy, trigger)) {
    emitMobileV2TraceEvent("rpc.outbox.drain.skipped_policy", {
      trigger,
      enabled: resolvedPolicy.enabled,
      autoSyncOnReconnect: resolvedPolicy.autoSyncOnReconnect,
    });
    return { attempted: 0, succeeded: 0, failed: 0, dead: 0, skippedByPolicy: true };
  }
  const policyOptions =
    resolvedPolicy !== undefined ? resolveMobileSyncOutboxOptions(resolvedPolicy) : undefined;
  const effectiveLimit = limit ?? policyOptions?.limit ?? 25;
  const executeTransport = createSupabaseExecutor(supabase);
  const deviceId = params.deviceId;
  const trackEntry = deviceId ? createFieldOpsOutboxEntryExecutor(supabase, async () => deviceId) : null;
  const executeEntry = async (entry: MobileV2OutboxEntryView, execute: RpcExecutor) => {
    const attempt = { ...entry, args: entry.args ?? {} };
    if (!trackEntry || !isReportableOutboxEntry(attempt)) {
      return execute(attempt.rpc, attempt.args, attempt.transport);
    }
    // Attestation is issued for the canonical operation before the tracking wrapper dispatches it.
    const args = await withMobileV2Attestation({ attestRpc }, attempt.rpc, attempt.args);
    return trackEntry({ ...attempt, args }, (rpc, params) =>
      callRpc({ supabase, schema: "api", name: rpc, params }));
  };
  emitMobileV2TraceEvent("rpc.outbox.drain.start", {
    limit: limit ?? policyOptions?.limit ?? null,
    force: force === true,
    trigger,
  });
  try {
    const result = await outbox.sync(
      async (rpc, args, transport = "rpc") => {
        if (transport === "rpc") {
          try {
            return await callRpc({ supabase, schema: "api", name: rpc, params: args, attestRpc });
          } catch (error) {
            // Keep the writer's refusal code readable in the stored outbox error (#2186).
            throw storableReceivingRefusal(storableRouteLoadRefusal(error));
          }
        }
        return await executeTransport(rpc, args, transport);
      },
      {
        limit: effectiveLimit,
        force: force === true,
        shouldRetry: (error) => !(error instanceof FieldOpsOutboxRejection) && isRetryableRpcError(error),
        ...(trackEntry ? { executeEntry } : {}),
        ...(onSucceeded !== undefined ? { onSucceeded } : {}),
        ...(policyOptions !== undefined
          ? { backoff: policyOptions.backoff, maxAttempts: policyOptions.maxAttempts }
          : {}),
      },
    );
    emitMobileV2TraceEvent("rpc.outbox.drain.end", {
      attempted: result.attempted,
      succeeded: result.succeeded,
      failed: result.failed,
      dead: result.dead,
    });
    void bufferMobileTelemetryEvent({
      event_type: "mobile.outbox",
      captured_at: new Date().toISOString(),
      metadata: { source: "drain", status: "complete" },
      network_state: "online",
      outbox_state: result.failed > 0 ? "failure" : "success",
      outbox_depth: result.failed + result.dead,
      retry_count: result.failed,
    }).catch(() => undefined);
    return result;
  } catch (error) {
    emitMobileV2TraceEvent("rpc.outbox.drain.error", {
      message: readRpcErrorFields(error).message ?? String(error),
    });
    void bufferMobileTelemetryEvent({
      event_type: "mobile.outbox",
      captured_at: new Date().toISOString(),
      metadata: { source: "drain", status: "error" },
      network_state: "online",
      outbox_state: "failure",
      retry_count: 1,
    }).catch(() => undefined);
    throw error;
  }
}

/** #2200: clears dead entries through the server discard report. Entries stay when offline or unconfirmed. */
export async function clearMobileV2DeadOutbox(params: {
  readonly supabase: MobileV2SupabaseClient | null;
  readonly store: Pick<OutboxStore, "list" | "remove">;
  readonly deviceId: string | null;
}): Promise<{ cleared: number; retained: number }> {
  const { supabase, store, deviceId } = params;
  return clearDeadOutboxEntries(store, supabase === null ? null : deviceId, (rpc, args) =>
    callRpc({ supabase, schema: "api", name: rpc, params: args }));
}

export async function refreshMobileV2QueriesAfterOutboxDrain(params: {
  readonly queryClient: QueryClient;
  readonly result: MobileV2OutboxDrainResult;
  readonly force?: boolean;
  /** How many of the succeeded entries were event logs, which no screen reads back. */
  readonly loggedEvents?: number;
}): Promise<void> {
  if (params.force !== true && params.result.succeeded <= 0) return;
  if (params.force !== true && params.result.succeeded <= (params.loggedEvents ?? 0)) {
    await Promise.all(["outbox-count", "outbox-entries"].map((key) =>
      params.queryClient.invalidateQueries({ queryKey: ["mobile-v2", "native-shell", key], refetchType: "active" })));
    return;
  }
  await params.queryClient.invalidateQueries({
    queryKey: ["mobile-v2"],
    refetchType: "active",
  });
}

/**
 * React hook that drains the outbox on a low-frequency tick plus
 * whenever the device transitions to online, honoring the tenant's
 * mobile_sync_policy (#990). Mount once at the V2 shell root so it
 * survives screen changes. No-op when `outbox` is absent (preview mode)
 * or `supabase` is null (boot phase).
 */
export function useMobileV2OutboxDrainer(params: {
  readonly outbox?: MobileV2OutboxDrainBundle;
  readonly deviceId?: string | null;
  readonly tickMs?: number;
  readonly onSucceeded?: (entry: MobileV2OutboxEntryView, result: unknown) => Promise<void>;
  /** Live device online state (e.g. from expo-network); false->true triggers a reconnect drain. */
  readonly online?: boolean;
  /** Optional policy reader override; defaults to MobileV2RpcContext.readSyncPolicy. */
  readonly readSyncPolicy?: MobileV2ReadSyncPolicy;
  /** Receives durable telemetry ingestion failures without masking outbox sync. */
  readonly onTelemetryFlushError?: (error: unknown) => void;
}): void {
  const ctx = useMobileV2Rpc();
  const queryClient = useQueryClient();
  const { outbox, deviceId } = params;
  const effectiveOnSucceeded = params.onSucceeded ?? ctx.onOutboxEntrySucceeded;
  const onSucceededRef = React.useRef(effectiveOnSucceeded);
  onSucceededRef.current = effectiveOnSucceeded;
  const tickMs = params.tickMs ?? 30_000;
  const readSyncPolicy = params.readSyncPolicy ?? ctx.readSyncPolicy;
  const onTelemetryFlushErrorRef = React.useRef(params.onTelemetryFlushError);
  onTelemetryFlushErrorRef.current = params.onTelemetryFlushError;
  const onlineRef = React.useRef<boolean | undefined>(params.online);
  onlineRef.current = params.online;
  const runRef = React.useRef<((trigger: MobileSyncTrigger) => Promise<void>) | null>(null);

  React.useEffect(() => {
    if (outbox === undefined || ctx.supabase === null) {
      runRef.current = null;
      return undefined;
    }
    let cancelled = false;
    let inFlight = false;
    const run = async (trigger: MobileSyncTrigger) => {
      if (cancelled || inFlight) return;
      if (trigger === "auto" && onlineRef.current === false) return;
      inFlight = true;
      let loggedEvents = 0;
      const flushTelemetry = async () => {
        try {
          // The schema-scoped client is created from the authenticated
          // Supabase client above. Keep telemetry independent from outbox
          // policy and drain failures so reconnect never strands diagnostics.
          await flushFieldOpsMobileTelemetryEvents({
            supabase: getMobileV2SupabaseSchemaClient(ctx.supabase!, "api"),
          });
        } catch (error) {
          emitMobileV2TraceEvent("rpc.error", {
            rpc: "ingest_fieldops_mobile_telemetry_v1",
            message: readRpcErrorFields(error).message ?? String(error),
          });
          try {
            onTelemetryFlushErrorRef.current?.(error);
          } catch {
            // Observability callbacks cannot turn a successful reconnect
            // drain into an unhandled rejection.
          }
        }
      };
      try {
        const result = await drainMobileV2Outbox({
          supabase: ctx.supabase,
          outbox,
          deviceId,
          attestRpc: ctx.attestRpc,
          onSucceeded: async (entry, value) => {
            if (entry.rpc === "ui_log_events_v1") loggedEvents += 1;
            await onSucceededRef.current?.(entry, value);
          },
          trigger,
          readSyncPolicy,
        });
        await refreshMobileV2QueriesAfterOutboxDrain({ queryClient, result, loggedEvents });
      } catch {
        /* drain/policy errors are emitted via trace; fail closed with no re-throw */
      } finally {
        await flushTelemetry();
        inFlight = false;
      }
    };
    const scheduler = createFieldOpsSyncScheduler((trigger: MobileSyncTrigger) => run(trigger));
    runRef.current = (trigger) => scheduler.schedule(trigger);
    // Initial drain on mount (when there's already a connected client
    // we may have queued entries from a previous offline run).
    void scheduler.schedule("auto");
    const interval = setInterval(() => {
      void scheduler.schedule("auto");
    }, Math.max(5_000, tickMs));
    // Online event triggers an immediate reconnect drain — most browsers/native
    // emit the event before reconnect-dependent React-query refetches.
    const onlineHandler = () => void scheduler.schedule("reconnect");
    const eventTarget =
      typeof globalThis !== "undefined" &&
      typeof (globalThis as { addEventListener?: unknown }).addEventListener === "function"
        ? (globalThis as unknown as {
            addEventListener: (e: string, h: () => void) => void;
            removeEventListener?: (e: string, h: () => void) => void;
          })
        : typeof globalThis !== "undefined" &&
            typeof (globalThis as { window?: { addEventListener?: unknown } }).window?.addEventListener === "function"
          ? ((globalThis as unknown as {
              window: {
                addEventListener: (e: string, h: () => void) => void;
                removeEventListener?: (e: string, h: () => void) => void;
              };
            }).window)
          : null;
    eventTarget?.addEventListener("online", onlineHandler);
    return () => {
      cancelled = true;
      runRef.current = null;
      clearInterval(interval);
      eventTarget?.removeEventListener?.("online", onlineHandler);
    };
  }, [outbox, deviceId, ctx.supabase, ctx.attestRpc, readSyncPolicy, queryClient, tickMs]);

  const prevOnlineRef = React.useRef<boolean | undefined>(params.online);
  React.useEffect(() => {
    const wasOnline = prevOnlineRef.current;
    prevOnlineRef.current = params.online;
    if (params.online !== true || wasOnline !== false) return;
    if (runRef.current === null) return;
    void runRef.current("reconnect");
  }, [params.online]);
}

/**
 * P1 audit fix: distinguish "preview mode (no supabase client)" from
 * "RPC failed (RLS denial / network error / shape drift)". Previously
 * every hook silently swallowed every error and returned its sample
 * fallback, which hid 42501 RLS denials behind seemingly-fresh data.
 *
 * Pattern:
 *   - supabase === null  → fallback (preview, never an error)
 *   - supabase connected → let the queryFn throw, react-query surfaces
 *     isError to the caller; callers can render a retry chip and the
 *     RPC layer keeps its strict error semantics.
 */
function isPreviewMode(supabase: MobileV2SupabaseClient | null): supabase is null {
  return supabase === null;
}

/**
 * Re-audit E10: a list/detail surface must show its loading skeleton
 * while its resolver query has not yet produced ANY envelope. The gate
 * keys off the query result itself (`data === undefined`) — NEVER a
 * screen-level `liveXxx = rpc.data ?? FIXTURE` value, because that value
 * is the non-empty preview fixture during the entire initial production
 * fetch window. A gate that inspected `liveXxx.<field>.length` would
 * therefore evaluate false, suppress the skeleton, and render the fixture
 * as live data. Once a real envelope (or, in preview mode, the
 * fixture-as-data) has settled, the surface renders it; a background
 * refetch keeps the settled data visible with no skeleton flash because
 * `data` is then defined.
 */
export function isMobileV2ListLoading(
  rpc: { readonly isLoading: boolean; readonly data: unknown },
): boolean {
  return rpc.isLoading && rpc.data === undefined;
}

/**
 * #600: a live resolver payload that fails shape validation. The parsers
 * throw it so react-query reports `isError` and the screen shows its
 * standard error state with a retry, never a fixture in its place.
 */
export function mobileV2MalformedPayload(rpc: string): Error {
  return new Error(`mobile_v2_rpc:${rpc} malformed payload`);
}

/**
 * #600: the one gate between fixtures and FieldOps screens. Showcase mode
 * (no Supabase client) shows the fixture from the first paint. A live read
 * starts with no data, so the screen shows its loading state, and it only
 * ever settles to the resolver's parsed payload or an error.
 */
export function fieldopsSurfaceQuery<T>(
  supabase: MobileV2SupabaseClient | null,
  fixture: T,
  readLive: (client: MobileV2SupabaseClient) => Promise<T>,
): { readonly initialData: T | undefined; readonly queryFn: () => Promise<T> } {
  if (isPreviewMode(supabase)) return { initialData: fixture, queryFn: async () => fixture };
  return { initialData: undefined, queryFn: () => readLive(supabase) };
}

/**
 * Re-audit E11: the loader induction bay must be sourced ONLY from a
 * settled `resolve_fieldops_loader_today_v1` envelope — never the
 * screen-level `liveLoaderToday = loaderTodayRpc.data ?? FIXTURE`
 * fallback. An in-flight or errored loader-today query (`data ===
 * undefined`) yields "" so the caller's empty-bay guard blocks the
 * `induct_fieldops_parcel_v1` write, instead of persisting the preview
 * fixture's demo bay ("B-04") into the real induction + decision_log.
 * A settled envelope's `bay` is already honest (mapFieldopsLoaderToday-
 * Envelope degrades a resolver-NULL bay to "").
 */
export function resolveFieldopsInductionBay(
  rpc: { readonly data: MobileV2LoaderTodayEnvelope | undefined },
): string {
  return rpc.data?.bay ?? "";
}

// ---------------------------------------------------------------------------
// Tasks — resolve_fieldops_tasks_v2
// ---------------------------------------------------------------------------

const TASKS_RPC = "resolve_fieldops_tasks_v2";

/**
 * #600: an empty task list is an honest empty day. A non-array, or rows
 * that are all invalid, is a malformed payload, so Tasks, Route and Today
 * show the error state instead of an empty route.
 */
export function readFieldopsTaskList(
  raw: unknown,
  rpcName = TASKS_RPC,
): ReadonlyArray<MobileV2Task> {
  if (!Array.isArray(raw)) throw mobileV2MalformedPayload(rpcName);
  const tasks = parseMobileV2TaskList(raw);
  if (raw.length > 0 && tasks.length === 0)
    throw mobileV2MalformedPayload(rpcName);
  return tasks;
}

export interface UseFieldopsTasksOptions {
  /**
   * Preview/offline showcase sample. Returned ONLY in preview mode
   * (`supabase === null`). Against a live resolver an empty task list is
   * an honest empty task day and passes through as `[]` — the fixture is
   * never substituted for a real driver's empty day (re-audit E8).
   */
  readonly fallback?: ReadonlyArray<MobileV2Task>;
  readonly enabled?: boolean;
  /** Pass-through useQuery overrides. */
  readonly query?: Omit<UseQueryOptions<ReadonlyArray<MobileV2Task>, Error>, "queryKey" | "queryFn">;
}

export function useFieldopsTasksRpc(
  options: UseFieldopsTasksOptions = {},
): UseQueryResult<ReadonlyArray<MobileV2Task>, Error> {
  const ctx = useMobileV2Rpc();
  const fallback = options.fallback ?? [];
  return useQuery<ReadonlyArray<MobileV2Task>, Error>({
    queryKey: ["mobile-v2", "tasks", ctx.activeRole, ctx.policyContext ?? null],
    ...fieldopsSurfaceQuery(ctx.supabase, fallback, async (supabase) => {
      const raw = await callRpc({
        supabase,
        name: TASKS_RPC,
        params: {
          p_active_role: ctx.activeRole,
          p_context: ctx.policyContext ?? {},
        },
      });
      // E8 (hidden mock): a live resolver returning an empty list is an
      // honest empty task day — pass it through as []. The fixture is
      // NEVER substituted here, so the Tasks screen renders its real
      // "All clear" empty state instead of fabricated jobs. (Genuine RPC
      // errors still throw → react-query isError surfaces the retry card.)
      return readFieldopsTaskList(raw, TASKS_RPC);
    }),
    enabled: options.enabled ?? (ctx.activeRole === "driver" || ctx.activeRole === "rider"),
    ...options.query,
  });
}

// ---------------------------------------------------------------------------
// Route — derived from resolve_fieldops_tasks_v1 (driver role)
//
// The Route screen renders the driver's stop list. There is no dedicated
// route resolver: `resolve_fieldops_tasks_v1` already returns the driver's
// `route_stops` (joined to shipments) as its driver-role task envelope —
// the same canonical source the Tasks screen consumes. This hook calls
// that RPC and projects each `stop:` task into the `MobileV2RouteStop`
// shape the screen expects, so route data stays resolver-driven (no
// hardcoded route list, no parallel migration).
// ---------------------------------------------------------------------------

/**
 * Map one driver task (a `stop:<route_stops UUID>` row from
 * `resolve_fieldops_tasks_v1`) to a `MobileV2RouteStop`. Status is
 * derived from canonical route-stop status first, then shipment status,
 * then task urgency/tone signals; `cod` reads `meta.cod_amount`.
 */
export function mapMobileV2TaskToRouteStop(
  task: MobileV2Task,
  index: number,
  projectEta = createMobileV2RouteEta("en", null),
): MobileV2RouteStop {
  const meta = task.meta;
  const seqRaw = meta.sequence_order;
  const seq =
    typeof seqRaw === "number" && Number.isFinite(seqRaw)
      ? Math.max(0, Math.round(seqRaw))
      : index + 1;
  const codRaw = meta.cod_amount;
  const cod =
    typeof codRaw === "number" && Number.isFinite(codRaw) && codRaw > 0
      ? codRaw
      : 0;
  const routeStopStatus =
    typeof meta.route_stop_status === "string" ? meta.route_stop_status.toLowerCase() : "";
  const shipmentStatus =
    typeof meta.shipment_status === "string" ? meta.shipment_status.toLowerCase() : "";
  let status: MobileV2RouteStopStatus;
  if (
    routeStopStatus === "done"
    || routeStopStatus === "delivered"
    || shipmentStatus === "delivered"
    || shipmentStatus === "completed"
  ) {
    status = "done";
  } else if (routeStopStatus === "partial") {
    status = "partial";
  } else if (
    routeStopStatus === "failed"
    || shipmentStatus === "failed"
    || shipmentStatus === "returned"
    || shipmentStatus === "cancelled"
  ) {
    status = "failed";
  } else if (task.tone === "danger" || task.tone === "warning") {
    status = "sla";
  } else if (task.urgency === "now") {
    status = "current";
  } else {
    status = "pending";
  }
  return Object.freeze({
    id: task.task_id,
    seq,
    customer: asNonEmpty(meta.customer_name) ?? task.title,
    // `sub` starts with the service level, so it is the last resort for a place.
    address: [asNonEmpty(meta.district), asNonEmpty(meta.street)].filter((part) => part !== null).join(" · ")
      || (task.area ?? task.sub ?? ""),
    ...projectEta(task.eta_iso),
    status,
    cod,
    codCurrency: deriveMobileV2TaskCodCurrency(task),
    fragile: false,
    attempts: 1,
    latitude: readRouteStopMetaNumber(meta, [
      "latitude",
      "lat",
      "destination_latitude",
      "dest_latitude",
      "stop_latitude",
    ]),
    longitude: readRouteStopMetaNumber(meta, [
      "longitude",
      "lng",
      "lon",
      "destination_longitude",
      "dest_longitude",
      "stop_longitude",
    ]),
    accuracyM: readRouteStopMetaNumber(meta, [
      "accuracy_m",
      "accuracyM",
      "location_accuracy_m",
      "geocoding_accuracy_m",
    ]),
    shortAddress: readRouteStopMetaString(meta, [
      "short_address",
      "shortAddress",
      "short_national_address",
      "national_short_address",
      "national_address",
      "short_code",
    ]),
    geocodingStatus: readRouteStopMetaString(meta, [
      "geocoding_status",
      "geocode_status",
      "address_validation_status",
      "review_status",
    ]),
    geocodingAccuracy: readRouteStopMetaString(meta, [
      "geocoding_accuracy",
      "geocode_accuracy",
      "match_accuracy",
      "address_accuracy",
    ]),
    geocodingProvider: readRouteStopMetaString(meta, [
      "geocoding_provider",
      "geocode_provider",
      "provider",
      "provider_name",
    ]),
    geocodingMatch: readRouteStopMetaString(meta, [
      "geocoding_match_strategy",
      "match_strategy",
      "match_type",
      "match_source",
    ]),
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asJsonNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function routeStopGeoRecords(meta: Readonly<Record<string, unknown>>): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [meta as Record<string, unknown>];
  for (const key of [
    "address",
    "delivery_address",
    "recipient_address",
    "location",
    "coordinates",
    "coordinate",
    "geo",
    "geocode",
    "geocoding",
    "destination",
    "stop_location",
  ]) {
    const nested = asRecord(meta[key]);
    if (nested !== null) records.push(nested);
  }
  return records;
}

function readRouteStopMetaString(
  meta: Readonly<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
): string | null {
  for (const record of routeStopGeoRecords(meta)) {
    for (const key of keys) {
      const value = asNonEmpty(record[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

function readRouteStopMetaNumber(
  meta: Readonly<Record<string, unknown>>,
  keys: ReadonlyArray<string>,
): number | null {
  for (const record of routeStopGeoRecords(meta)) {
    for (const key of keys) {
      const value = asFiniteNumber(record[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

export function parseMobileV2RouteManifestSummary(
  raw: unknown,
  routeLabelFallback: string | null,
  locale = "en",
): MobileV2RouteManifestSummary | null {
  const manifest = asRecord(raw);
  if (manifest === null) return null;
  const routeRunId = asNonEmpty(manifest.route_run_id);
  const routeLabel = asNonEmpty(routeLabelFallback) ?? (routeRunId ? `RT-${routeRunId.slice(0, 8)}` : null);
  if (routeLabel === null) return null;

  const assignment = asRecord(manifest.route_assignment) ?? {};
  const text = getStrings(resolveLocaleCode(locale)).route.manifest;
  const number = (value: number): string => formatMobileV2Number(value, locale);
  // The assignment mode is set as soon as a driver or partner has the route.
  const status = asNonEmpty(assignment.assignment_status)?.toLowerCase()
    ?? (asNonEmpty(assignment.assignment_mode) === null ? "pending" : "assigned");
  const assignmentLabel = Object.hasOwn(text.assignment, status)
    ? text.assignment[status as keyof typeof text.assignment]
    : text.assignment.assigned;

  const scanOut = asRecord(manifest.scan_out) ?? {};
  const expectedStops = Math.max(0, Math.round(asFiniteNumber(scanOut.expected_stop_count) ?? 0));
  const scannedStops = Math.max(0, Math.round(asFiniteNumber(scanOut.scanned_stop_count) ?? 0));
  const missingStops = Math.max(0, Math.round(asFiniteNumber(scanOut.missing_stop_count) ?? 0));
  const unexpectedScans = Math.max(0, Math.round(asFiniteNumber(scanOut.unexpected_scan_count) ?? 0));
  const readyForDeparture = scanOut.ready_for_departure === true;
  const scanOutLabel = readyForDeparture
    ? text.scanReady.replace("{scanned}", () => number(scannedStops)).replace("{expected}", () => number(expectedStops))
    : unexpectedScans > 0
      ? text.scanUnexpected.replace("{count}", () => number(unexpectedScans))
      : text.scanMissing.replace("{missing}", () => number(missingStops)).replace("{expected}", () => number(expectedStops));

  const routeDeparture = asRecord(manifest.route_departure);
  const departed = routeDeparture !== null && asNonEmpty(routeDeparture.confirmed_at) !== null;
  const departureLabel = departed
    ? text.departed
    : readyForDeparture
      ? text.readyToDepart
      : text.notReadyToDepart;

  const runStatus = asNonEmpty(manifest.route_run_status)?.toLowerCase() ?? "";
  const answerStatus = status === "assigned" || status === "acknowledged" || status === "refused" ? status : null;
  const answerable = !departed
    && !["completed", "canceled", "cancelled"].includes(runStatus)
    && asNonEmpty(assignment.driver_user_id) !== null;
  const assignmentAnswer: MobileV2RouteManifestSummary["assignmentAnswer"] =
    answerable && routeRunId !== null && answerStatus !== null ? { routeRunId, status: answerStatus } : undefined;

  return Object.freeze({
    routeLabel,
    assignmentLabel,
    scanOutLabel,
    departureLabel,
    readyForDeparture,
    departed,
    ...(assignmentAnswer === undefined ? {} : { assignmentAnswer }),
  });
}

async function fetchMobileV2RouteManifestSummary(
  supabase: MobileV2SupabaseClient,
  routeRunId: string,
  routeLabel: string | null,
  locale: string,
): Promise<MobileV2RouteManifestSummary | null> {
  const name = "ui_route_run_execution_manifest_v1";
  try {
    const raw = await callRpc({
      supabase,
      schema: "api",
      name,
      params: { p_route_run_id: routeRunId },
    });
    return parseMobileV2RouteManifestSummary(raw, routeLabel, locale);
  } catch (error) {
    if (isMissingRpcError(error, `api.${name}`)) return null;
    throw error;
  }
}

export interface MobileV2RouteTaskSelection {
  readonly stopTasks: ReadonlyArray<MobileV2Task>;
  readonly routeRunId: string | null;
  readonly routeId: string | null;
}

function isMobileV2RouteTaskActionable(task: MobileV2Task): boolean {
  const routeStopStatus = asNonEmpty(task.meta.route_stop_status)?.toLowerCase() ?? null;
  if (
    routeStopStatus !== null
    && ["done", "failed", "partial", "completed", "cancelled", "canceled"].includes(routeStopStatus)
  ) {
    return false;
  }
  const cta = asNonEmpty(task.cta)?.toLowerCase() ?? null;
  return cta === null || !["done", "failed", "partial"].includes(cta);
}

export function selectMobileV2RouteTasks(
  tasks: ReadonlyArray<MobileV2Task>,
  preferredTaskId: string | null = null,
  preferredRouteRunId: string | null = null,
): MobileV2RouteTaskSelection {
  const byRouteRun = new Map<string, MobileV2Task[]>();
  let preferredTaskRouteRunId: string | null = null;
  for (const task of tasks) {
    // Loader parcel tasks (`parcel:<stop>:<box>`) belong to their route run too.
    if (!task.task_id.startsWith("stop:") && !task.task_id.startsWith("parcel:")) continue;
    const routeRunId = asNonEmpty(task.meta.route_run_id);
    if (routeRunId === null) continue;
    if (preferredTaskId !== null && task.task_id === preferredTaskId) {
      preferredTaskRouteRunId = routeRunId;
    }
    const existing = byRouteRun.get(routeRunId);
    if (existing) {
      existing.push(task);
    } else {
      byRouteRun.set(routeRunId, [task]);
    }
  }

  let routeRunId: string | undefined;
  if (preferredRouteRunId !== null && byRouteRun.has(preferredRouteRunId)) {
    routeRunId = preferredRouteRunId;
  }
  if (routeRunId === undefined && preferredTaskRouteRunId !== null && byRouteRun.has(preferredTaskRouteRunId)) {
    routeRunId = preferredTaskRouteRunId;
  }
  for (const [candidateRouteRunId, routeTasks] of byRouteRun.entries()) {
    if (routeRunId !== undefined) break;
    if (routeTasks.some(isMobileV2RouteTaskActionable)) {
      routeRunId = candidateRouteRunId;
      break;
    }
  }
  routeRunId ??= byRouteRun.keys().next().value as string | undefined;
  if (!routeRunId) {
    return Object.freeze({
      stopTasks: Object.freeze([]),
      routeRunId: null,
      routeId: null,
    });
  }

  return Object.freeze({
    stopTasks: Object.freeze([...(byRouteRun.get(routeRunId) ?? [])]),
    routeRunId,
    routeId: `RT-${routeRunId.slice(0, 8)}`,
  });
}

export interface MobileV2RouteEnvelope {
  readonly rows: ReadonlyArray<MobileV2RouteStop>;
  readonly totalStops: number;
  /**
   * Route-run id label for the Live-route map header. Resolved from the
   * first stop task's `meta.route_run_id` (resolve_fieldops_tasks_v1) so
   * the map screen renders a real run id, not a fixture constant. `null`
   * when the resolver returned no stops (no active route).
   */
  readonly routeId: string | null;
  readonly routeRunId: string | null;
  readonly manifestSummary: MobileV2RouteManifestSummary | null;
  /** #600: the Today screen's values, projected from the same route read. */
  readonly today: MobileV2TodaySummary;
}

/**
 * Project the Today summary from the live route rows. No live resolver
 * gives a finish ETA or route distance yet, so ETA is the last open
 * stop's ETA and distance stays `null` (shown as a dash). COD is totalled
 * by recorded currency. When open stops mix currencies, `codTotals` holds
 * one total per currency. Unrecorded COD is counted separately.
 */
export function projectMobileV2TodaySummary(
  rows: ReadonlyArray<MobileV2RouteStop>,
): MobileV2TodaySummary {
  const open = rows.filter((r) => r.status !== "done" && r.status !== "failed");
  // A partly delivered stop is finished: it is never the next stop.
  const active = open.find((r) => r.status === "current") ?? open.find((r) => r.status !== "partial") ?? null;
  const lastEta = open.length > 0 ? open[open.length - 1].sla : "—";
  const codTotals = totalMobileV2CodByCurrency(open.map((r) => ({ currency: r.codCurrency ?? null, amount: r.cod })));
  const codUnrecordedCount = open.filter((r) => r.cod > 0 && r.codCurrency == null).length;
  const mixed = codTotals.length > 1;
  const single = mixed ? undefined : codTotals[0];
  return Object.freeze({
    done: rows.filter((r) => r.status === "done").length,
    total: rows.length,
    pending: open.length,
    failed: rows.filter((r) => r.status === "failed").length,
    slaRisk: rows.filter((r) => r.status === "sla").length,
    etaFinish: lastEta === "—" ? "" : lastEta,
    distanceKm: null,
    codExpected: mixed ? null : (single?.amount ?? 0),
    codCurrency: single?.currency ?? null,
    ...(codUnrecordedCount > 0 ? { codUnrecordedCount } : {}),
    ...(mixed ? { codTotals } : {}),
    activeStop: active === null
      ? null
      : Object.freeze({
          id: active.id,
          seq: active.seq,
          customer: active.customer,
          address: active.address,
          sla: active.sla,
          cod: active.cod,
          codCurrency: active.codCurrency,
          fragile: active.fragile,
        }),
  });
}

export interface MobileV2RouteDepartureConfirmation {
  readonly routeRunId: string;
  readonly status: string | null;
  readonly startedAt: string | null;
  readonly scanOut: Record<string, unknown>;
  readonly routeDeparture: Record<string, unknown>;
}

export function parseMobileV2RouteDepartureConfirmation(
  raw: unknown,
): MobileV2RouteDepartureConfirmation {
  const record = asRecord(raw);
  const routeRunId = asNonEmpty(record?.route_run_id);
  if (routeRunId === null) {
    throw new Error(`mobile_v2_rpc: unexpected route departure response ${JSON.stringify(raw)}`);
  }
  return Object.freeze({
    routeRunId,
    status: asNonEmpty(record?.status),
    startedAt: asNonEmpty(record?.started_at),
    scanOut: Object.freeze(asRecord(record?.scan_out) ?? {}),
    routeDeparture: Object.freeze(asRecord(record?.route_departure) ?? {}),
  });
}

export interface ConfirmFieldopsRouteDepartureInput {
  readonly p_route_run_id: string;
  readonly p_route_stop_id?: string | null;
  readonly p_task_id?: string | null;
  readonly p_ops_session_id?: string | null;
}

export function buildConfirmFieldopsRouteDepartureRpcInput(
  input: ConfirmFieldopsRouteDepartureInput,
): {
  readonly route_run_id: string;
  readonly route_stop_id: string | null;
  readonly task_id: string | null;
  readonly ops_session_id: string | null;
} {
  const routeRunId = input.p_route_run_id.trim();
  if (!isMobileV2PersistedUuid(routeRunId)) {
    throw new Error("mobile_v2_rpc: route departure requires a persisted route_run_id");
  }
  return Object.freeze({
    route_run_id: routeRunId,
    route_stop_id: asNonEmpty(input.p_route_stop_id) ?? null,
    task_id: asNonEmpty(input.p_task_id) ?? null,
    ops_session_id: asNonEmpty(input.p_ops_session_id) ?? null,
  });
}

export function useFieldopsConfirmRouteDepartureMutation(
  options?: Omit<
    UseMutationOptions<
      MobileV2RouteDepartureConfirmation,
      Error,
      ConfirmFieldopsRouteDepartureInput
    >,
    "mutationFn"
  >,
): UseMutationResult<
  MobileV2RouteDepartureConfirmation,
  Error,
  ConfirmFieldopsRouteDepartureInput
> {
  const ctx = useMobileV2Rpc();
  return useMutation<
    MobileV2RouteDepartureConfirmation,
    Error,
    ConfirmFieldopsRouteDepartureInput
  >({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const pInput = buildConfirmFieldopsRouteDepartureRpcInput(input);
      if (isPreviewMode(ctx.supabase)) {
        return parseMobileV2RouteDepartureConfirmation({
          route_run_id: pInput.route_run_id,
          status: "in_progress",
          started_at: new Date().toISOString(),
          scan_out: { ready_for_departure: true },
          route_departure: { confirmed_at: new Date().toISOString() },
        });
      }
      const raw = await callRpcOrEnqueue(ctx, "ui_confirm_route_run_departure_v1", {
        p_input: pInput,
      });
      return parseMobileV2RouteDepartureConfirmation(raw);
    },
  });
}

export interface RecordFieldopsRouteLoadScanInput {
  readonly p_scan: {
    readonly route_run_id: string;
    readonly route_stop_id: string;
    readonly shipment_id: string;
    readonly client_id: string;
    readonly branch_id?: string | null;
    readonly barcode: string;
    readonly scan_type: "load";
    readonly device_id?: string | null;
    readonly ops_session_id?: string | null;
    readonly captured_at: string;
    readonly metadata?: Record<string, unknown>;
  };
}

export interface MobileV2RouteLoadScanReadback {
  readonly scanEventId: string;
  readonly created: boolean;
  readonly idempotencyKey: string;
  readonly routeRunId: string;
  readonly routeStopId: string;
  readonly barcode: string;
}

function readRouteLoadScanRow(raw: unknown): Record<string, unknown> | null {
  if (Array.isArray(raw)) {
    const first = raw[0];
    return first !== null && typeof first === "object" && !Array.isArray(first)
      ? (first as Record<string, unknown>)
      : null;
  }
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

export function parseMobileV2RouteLoadScanReadback(
  raw: unknown,
  input: RecordFieldopsRouteLoadScanInput["p_scan"],
  idempotencyKey: string,
): MobileV2RouteLoadScanReadback {
  const row = readRouteLoadScanRow(raw);
  const scanEventId = asNonEmpty(row?.scan_event_id);
  if (scanEventId === null) {
    throw new Error(`mobile_v2_rpc: unexpected route load scan readback ${JSON.stringify(raw)}`);
  }
  return Object.freeze({
    scanEventId,
    created: row?.created === true,
    idempotencyKey,
    routeRunId: input.route_run_id,
    routeStopId: input.route_stop_id,
    barcode: input.barcode,
  });
}

export function useFieldopsRecordRouteLoadScanMutation(
  options?: Omit<
    UseMutationOptions<
      MobileV2RouteLoadScanReadback,
      Error,
      RecordFieldopsRouteLoadScanInput
    >,
    "mutationFn"
  >,
): UseMutationResult<
  MobileV2RouteLoadScanReadback,
  Error,
  RecordFieldopsRouteLoadScanInput
> {
  const ctx = useMobileV2Rpc();
  return useMutation<
    MobileV2RouteLoadScanReadback,
    Error,
    RecordFieldopsRouteLoadScanInput
  >({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      const scan = {
        ...input.p_scan,
        idempotency_key: `mobile-v2-route-load-${input.p_scan.route_run_id}-${input.p_scan.route_stop_id}-${key}`,
        metadata: {
          ...(input.p_scan.metadata ?? {}),
          source: "fieldops_mobile_v2_route_scan_out",
          mobile_v2_only: true,
        },
      };
      if (isPreviewMode(ctx.supabase)) {
        return parseMobileV2RouteLoadScanReadback(
          [{ scan_event_id: `preview-${key}`, created: true }],
          scan,
          key,
        );
      }
      const raw = await callRpcOrEnqueue(ctx, "record_scan_event_v1", { p_scan: scan });
      return parseMobileV2RouteLoadScanReadback(raw, scan, key);
    },
  });
}

/**
 * #1012: raised by `recordMobileV2StopParcelScan` when `record_scan_event_v1`
 * returned without an RPC error, but the response body lacked a non-empty
 * `scan_event_id`. Callers verify the stop readback instead of treating this
 * as a refused or offline-queued write.
 */
export class MobileV2StopParcelScanReadbackError extends Error {
  readonly code = "MOBILE_V2_STOP_PARCEL_SCAN_READBACK" as const;

  constructor() {
    super("mobile_v2_rpc: unexpected stop parcel scan readback");
    this.name = "MobileV2StopParcelScanReadbackError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isMobileV2StopParcelScanReadbackError(
  error: unknown,
): error is MobileV2StopParcelScanReadbackError {
  return error instanceof MobileV2StopParcelScanReadbackError;
}

/**
 * #983: record one V2 stop parcel scan (`scan_type` `stop_parcel`) through
 * the shared RPC execution point, so offline enqueue and device checks
 * apply as for every other V2 write. Resolves the recorded scan event id.
 */
export async function recordMobileV2StopParcelScan(
  ctx: MobileV2RpcContext,
  args: { readonly p_scan: Record<string, unknown> },
): Promise<string> {
  if (isPreviewMode(ctx.supabase)) return `preview-${newIdempotencyKey()}`;
  const raw = await callRpcOrEnqueue(ctx, "record_scan_event_v1", { p_scan: args.p_scan });
  const scanEventId = asNonEmpty(readRouteLoadScanRow(raw)?.scan_event_id);
  if (scanEventId === null) {
    emitMobileV2TraceEvent("rpc.error", {
      rpc: "record_scan_event_v1",
      message: "unexpected stop parcel scan readback", // i18n-literal-ok: structured telemetry diagnostic, not user-facing copy
    });
    throw new MobileV2StopParcelScanReadbackError();
  }
  return scanEventId;
}

export function useFieldopsRecordStopParcelScanMutation(): UseMutationResult<
  string,
  Error,
  { readonly p_scan: Record<string, unknown> }
> {
  const ctx = useMobileV2Rpc();
  return useMutation<string, Error, { readonly p_scan: Record<string, unknown> }>({
    mutationFn: (args) => recordMobileV2StopParcelScan(ctx, args),
  });
}

export interface MobileV2LookupValue {
  readonly value: string;
  readonly label: string;
  /** #984: set only when the server row carries them. */
  readonly description?: string;
  readonly isDefault?: true;
  readonly metadata?: Record<string, unknown>;
}

/** #602: lookup rows in server order; a row's label falls back to its value. */
export function mapMobileV2LookupValues(raw: unknown): ReadonlyArray<MobileV2LookupValue> {
  if (!Array.isArray(raw)) throw mobileV2MalformedPayload("list_lookup_values_v1");
  return raw.flatMap((row) => {
    const record = asRecord(row);
    const value = asNonEmpty(record?.value);
    if (value === null) return [];
    const description = asNonEmpty(record?.description);
    const metadata = asRecord(record?.metadata);
    return [{
      value,
      label: asNonEmpty(record?.label) ?? value,
      ...(description !== null ? { description } : {}),
      ...(record?.is_default === true ? { isDefault: true as const } : {}),
      ...(metadata !== null && Object.keys(metadata).length > 0 ? { metadata } : {}),
    }];
  });
}

/**
 * #1030: one device cache entry per tenant, user and lookup category, so
 * another tenant or user never reads it. Null (nothing cached) while either
 * id is unknown.
 */
export function mobileV2LookupCacheKey(
  policyContext: Readonly<Record<string, unknown>> | undefined,
  category: string,
): string | null {
  const organizationId = readMobileV2PolicyContextId(policyContext, "organization_id");
  const userId = readMobileV2PolicyContextId(policyContext, "user_id");
  if (organizationId === null || userId === null) return null;
  return JSON.stringify(["mobile-v2-lookup-values", 1, organizationId, userId, category]);
}

/**
 * #1030: a cached row is offered only while it is active and effective at
 * the device's time. Rows are stored as the server returned them; the
 * server still refuses a mode retired after the list was cached.
 */
function isMobileV2LookupRowEffective(row: unknown, nowMs: number): boolean {
  const record = asRecord(row);
  if (record === null) return false;
  if (record.status !== undefined && record.status !== null && record.status !== "active") return false;
  const from = Date.parse(typeof record.effective_from === "string" ? record.effective_from : "");
  const until = Date.parse(typeof record.effective_until === "string" ? record.effective_until : "");
  return !(from > nowMs) && !(until <= nowMs);
}

/**
 * #602: one lookup category through the existing `api.list_lookup_values_v1`
 * reader, which grants a driver the categories their registry commands
 * declare. Exported so tests run the real read without a query client.
 * #1030: with a cache, a good read is kept on the device and a network
 * failure falls back to it; a server refusal is never masked.
 */
export async function readMobileV2LookupValues(
  supabase: SupabaseClient | null,
  category: string,
  cache?: { readonly store: MobileV2LookupCache; readonly key: string; readonly now?: () => Date },
): Promise<ReadonlyArray<MobileV2LookupValue>> {
  const now = cache?.now ?? (() => new Date());
  let raw: unknown;
  try {
    raw = await callRpc({
      supabase,
      schema: "api",
      name: "list_lookup_values_v1",
      params: { p_category: category },
    });
  } catch (error) {
    if (cache === undefined || !isRetryableRpcError(error)) throw error;
    const cached = asRecord(await cache.store.get(cache.key).catch(() => null));
    const rows = cached?.rows;
    if (!Array.isArray(rows)) throw error;
    const nowMs = now().getTime();
    return mapMobileV2LookupValues(rows.filter((row) => isMobileV2LookupRowEffective(row, nowMs)));
  }
  const values = mapMobileV2LookupValues(raw);
  // A failed write loses only the offline copy; the read itself succeeded.
  if (cache !== undefined) {
    await cache.store.set(cache.key, { fetched_at: now().toISOString(), rows: raw }).catch(() => undefined);
  }
  return values;
}

export function useFieldopsLookupValues(
  category: string,
  options: { readonly enabled: boolean },
): UseQueryResult<ReadonlyArray<MobileV2LookupValue>, Error> {
  const ctx = useMobileV2Rpc();
  const cacheKey = mobileV2LookupCacheKey(ctx.policyContext, category);
  const cache = ctx.lookupCache !== undefined && cacheKey !== null
    ? { store: ctx.lookupCache, key: cacheKey }
    : undefined;
  return useQuery<ReadonlyArray<MobileV2LookupValue>, Error>({
    queryKey: ["mobile-v2", "lookup-values", category, cacheKey],
    enabled: options.enabled && isDriverRoleSettledForRpc(ctx),
    // #1030: run the read offline too, so it can fall back to the device copy.
    networkMode: "always",
    ...fieldopsSurfaceQuery<ReadonlyArray<MobileV2LookupValue>>(
      ctx.supabase,
      [],
      (supabase) => readMobileV2LookupValues(supabase, category, cache),
    ),
  });
}

export interface UseFieldopsRouteOptions {
  /** Fallback envelope in preview mode. */
  readonly fallback: MobileV2RouteEnvelope;
  readonly locale?: string;
  readonly timeZone: string | null;
  readonly preferredTaskId?: string | null;
  readonly preferredRouteRunId?: string | null;
  readonly enabled?: boolean;
  readonly query?: Omit<UseQueryOptions<MobileV2RouteEnvelope, Error>, "queryKey" | "queryFn">;
}

/**
 * #600: the route read behind Route, Map and Today. The fixture route is a
 * showcase sample only. Exported so tests run the real read without a
 * query client.
 */
export function fieldopsRouteQuery(
  ctx: Pick<MobileV2RpcContext, "supabase" | "activeRole" | "policyContext" | "batchCache">,
  options: Pick<UseFieldopsRouteOptions, "fallback" | "preferredTaskId" | "preferredRouteRunId" | "locale" | "timeZone" | "enabled">,
) {
  const { locale = "en", timeZone } = options;
  return {
    queryKey: [
      "mobile-v2",
      "route",
      ctx.activeRole,
      ctx.policyContext ?? null,
      options.preferredTaskId ?? null,
      options.preferredRouteRunId ?? null,
      locale,
      timeZone,
    ] as const,
    ...fieldopsSurfaceQuery<MobileV2RouteEnvelope>(ctx.supabase, options.fallback, async (supabase) => {
      const raw = await callRpc({
        supabase,
        name: TASKS_RPC,
        params: {
          p_active_role: ctx.activeRole,
          p_context: ctx.policyContext ?? {},
        },
      });
      const tasks = readFieldopsTaskList(raw, TASKS_RPC);
      // Route rows are scoped to one backend route run so pickup cards
      // and stale stops cannot render under the selected manifest.
      const routeSelection = selectMobileV2RouteTasks(
        tasks,
        options.preferredTaskId ?? null,
        options.preferredRouteRunId ?? null,
      );
      const { stopTasks, routeRunId, routeId } = routeSelection;
      if (stopTasks.length === 0) {
        const envelope = Object.freeze({
          rows: Object.freeze([]),
          totalStops: 0,
          routeId: null,
          routeRunId: null,
          manifestSummary: null,
          today: projectMobileV2TodaySummary([]),
        });
        const scope = mobileV2BatchScopeFromPolicyContext(ctx.policyContext);
        if (ctx.batchCache !== undefined && scope !== null) {
          await persistMobileV2BatchSnapshot({
            cache: ctx.batchCache,
            scope,
            collection: "route-manifest",
            records: [],
          }).catch(() => undefined);
        }
        return envelope;
      }
      const projectEta = createMobileV2RouteEta(locale, timeZone);
      const rows = stopTasks
        .map((t, i) => mapMobileV2TaskToRouteStop(t, i, projectEta))
        .slice()
        .sort((a, b) => a.seq - b.seq);
      const manifestSummary = routeRunId
        ? await fetchMobileV2RouteManifestSummary(supabase, routeRunId, routeId, locale)
        : null;
      const envelope = Object.freeze({
        rows: Object.freeze(rows),
        totalStops: rows.length,
        routeId,
        routeRunId,
        manifestSummary,
        today: projectMobileV2TodaySummary(rows),
      });
      const scope = mobileV2BatchScopeFromPolicyContext(ctx.policyContext);
      if (ctx.batchCache !== undefined && scope !== null) {
        // A complete route and its canonical manifest summary are one cache
        // snapshot. A reconnect never observes a half-written route.
        await persistMobileV2BatchSnapshot({
          cache: ctx.batchCache,
          scope,
          collection: "route-manifest",
          records: envelope.rows.map((row) => ({
            id: row.id,
            idempotencyKey: `${routeRunId ?? "route"}:${row.id}`,
            payload: row,
          })),
          metadata: envelope.manifestSummary,
        }).catch(() => undefined);
      }
      return envelope;
    }),
    enabled: options.enabled ?? (ctx.activeRole === "driver" || ctx.activeRole === "rider"),
  };
}

export function useFieldopsRouteRpc(
  options: UseFieldopsRouteOptions,
): UseQueryResult<MobileV2RouteEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2RouteEnvelope, Error>({
    ...fieldopsRouteQuery(ctx, options),
    ...options.query,
  });
}

// ---------------------------------------------------------------------------
// Pickups — resolve_fieldops_pickups_v1
// ---------------------------------------------------------------------------

export interface UseFieldopsPickupsOptions {
  readonly fallback?: ReadonlyArray<MobileV2Pickup>;
  readonly enabled?: boolean;
  readonly query?: Omit<UseQueryOptions<ReadonlyArray<MobileV2Pickup>, Error>, "queryKey" | "queryFn">;
}

function asMetaRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readStringField(
  row: Record<string, unknown>,
  meta: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): string | null {
  for (const key of keys) {
    const rowValue = row[key];
    if (typeof rowValue === "string" && rowValue.trim().length > 0) return rowValue.trim();
    const metaValue = meta[key];
    if (typeof metaValue === "string" && metaValue.trim().length > 0) return metaValue.trim();
  }
  return null;
}

function readNumberField(
  row: Record<string, unknown>,
  meta: Record<string, unknown>,
  keys: ReadonlyArray<string>,
): number | null {
  for (const key of keys) {
    const rowValue = row[key];
    if (typeof rowValue === "number" && Number.isFinite(rowValue)) return rowValue;
    const metaValue = meta[key];
    if (typeof metaValue === "number" && Number.isFinite(metaValue)) return metaValue;
    if (typeof rowValue === "string" && rowValue.trim().length > 0) {
      const parsed = Number(rowValue);
      if (Number.isFinite(parsed)) return parsed;
    }
    if (typeof metaValue === "string" && metaValue.trim().length > 0) {
      const parsed = Number(metaValue);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function parsePickupStatus(raw: unknown): MobileV2Pickup["status"] {
  const status = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (["completed", "done", "in_transit", "picked_up"].includes(status)) return "completed";
  if (["failed", "pickup_failed", "exception"].includes(status)) return "failed";
  return "pending";
}

// `_fallback` is unused since #600: live reads never substitute fixtures.
// It stays in the signature so existing callers keep compiling.
export function parsePickupList(raw: unknown, _fallback?: ReadonlyArray<MobileV2Pickup>): ReadonlyArray<MobileV2Pickup> {
  // P0 audit fix: previously fabricated `expectedQty` and `priority`
  // from the task `priority` numeric (e.g. priority 88 -> 9 parcels)
  // which invented business data. Now we read shape-correct fields only:
  // a row supplies expected_qty / picked / status / priority directly
  // (production: resolve_fieldops_pickups_v1 ships those fields), or
  // we report a truthful empty (expectedQty=0, status="pending",
  // priority="normal", sealRequired=false) until they exist.
  // An empty array is a legitimate "no pickups today" state. A non-array,
  // or rows that are all invalid, is a malformed payload (#600).
  if (!Array.isArray(raw)) throw mobileV2MalformedPayload("resolve_fieldops_pickups_v1");
  if (raw.length === 0) return Object.freeze([]);
  const out: MobileV2Pickup[] = [];
  for (const r of raw) {
    if (r === null || typeof r !== "object") continue;
    const row = r as Record<string, unknown>;
    const meta = asMetaRecord(row.meta);
    const routeStopId = readStringField(row, meta, ["route_stop_id", "stop_id"]);
    const idRaw = routeStopId ?? row.id ?? row.code ?? row.task_id ?? row.title;
    if (typeof idRaw !== "string" || idRaw.length === 0) continue;
    const routeStopTaskId = readStringField(row, meta, ["route_stop_task_id", "task_uuid"]);
    const shipmentId = readStringField(row, meta, ["shipment_id"]);
    const clientId = readStringField(row, meta, ["client_id"]);
    const routeRunId = readStringField(row, meta, ["route_run_id"]);
    const workflowRunId = readStringField(row, meta, ["workflow_run_id"]);
    const expectedQtyRaw = readNumberField(row, meta, ["expected_qty", "box_count"]);
    const expectedQty =
      expectedQtyRaw !== null
        ? Math.max(0, Math.round(expectedQtyRaw))
        : 0;
    const rawStatus = readStringField(row, meta, ["status", "pickup_status", "route_stop_status", "shipment_status"]);
    const status = parsePickupStatus(rawStatus);
    const pickedRaw = readNumberField(row, meta, ["picked", "picked_qty", "confirmed_quantity"]);
    const picked =
      pickedRaw !== null
        ? Math.max(0, Math.min(expectedQty, Math.round(pickedRaw)))
        : status === "completed"
          ? expectedQty
          : 0;
    const priorityScore = readNumberField(row, meta, ["priority", "priority_score"]);
    const priorityIn = typeof row.priority === "string" ? row.priority : priorityScore !== null && priorityScore >= 75 ? "high" : "normal";
    const failureReason = readStringField(row, meta, ["failure_reason", "status_reason", "reason_code"]);
    const failureNote = readStringField(row, meta, ["failure_note", "failure_notes", "exception_notes"]);
    out.push(
      Object.freeze({
        id: idRaw,
        routeStopId,
        routeStopTaskId,
        shipmentId,
        clientId,
        routeRunId,
        workflowRunId,
        failureReason,
        failureNote,
        wb: readStringField(row, meta, ["wb", "code", "tracking_number"]) ?? idRaw,
        merchant: readStringField(row, meta, ["merchant", "sender_name", "title"]) ?? idRaw,
        address: readStringField(row, meta, ["address", "origin_address", "area"]) ?? "",
        area: readStringField(row, meta, ["area"]) ?? "",
        window: readStringField(row, meta, ["window", "planned_window"]) ?? "",
        instructions: readStringField(row, meta, ["instructions"]) ?? undefined,
        expectedQty,
        picked,
        status,
        priority: priorityIn === "high" ? "high" : "normal",
        sealRequired: row.seal_required === true || meta.seal_required === true,
        latitude: readNumberField(row, meta, ["latitude"]),
        longitude: readNumberField(row, meta, ["longitude"]),
        sequence: readNumberField(row, meta, ["sequence_order"]),
      }),
    );
  }
  if (out.length === 0) throw mobileV2MalformedPayload("resolve_fieldops_pickups_v1");
  return Object.freeze(out);
}

export function findMobileV2PickupReadback(
  rows: ReadonlyArray<MobileV2Pickup>,
  reference: Pick<MobileV2Pickup, "id" | "routeStopId" | "routeStopTaskId" | "shipmentId" | "workflowRunId">,
): MobileV2Pickup | null {
  const refs = new Set(
    [reference.id, reference.routeStopId, reference.routeStopTaskId, reference.shipmentId, reference.workflowRunId]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0),
  );
  if (refs.size === 0) return null;
  return rows.find((row) => (
    refs.has(row.id)
    || (typeof row.routeStopId === "string" && refs.has(row.routeStopId))
    || (typeof row.routeStopTaskId === "string" && refs.has(row.routeStopTaskId))
    || (typeof row.shipmentId === "string" && refs.has(row.shipmentId))
    || (typeof row.workflowRunId === "string" && refs.has(row.workflowRunId))
  )) ?? null;
}

export function useFieldopsPickupsRpc(
  options: UseFieldopsPickupsOptions = {},
): UseQueryResult<ReadonlyArray<MobileV2Pickup>, Error> {
  const ctx = useMobileV2Rpc();
  const fallback = options.fallback ?? [];
  return useQuery<ReadonlyArray<MobileV2Pickup>, Error>({
    queryKey: ["mobile-v2", "pickups", ctx.activeRole],
    ...fieldopsSurfaceQuery(ctx.supabase, fallback, async (supabase) => {
      const raw = await callRpc({
        supabase,
        name: "resolve_fieldops_pickups_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      });
      return parsePickupList(raw);
    }),
    enabled: options.enabled ?? (ctx.activeRole === "driver" || ctx.activeRole === "rider"),
    ...options.query,
  });
}

// ---------------------------------------------------------------------------
// Trips — backed by `resolve_fieldops_trips_v1` (migration
// `202605120100_resolve_fieldops_trips_v1_audit_fixup.sql`). Parses the
// returned row set with `parseTripList` for shape-drift safety.
// ---------------------------------------------------------------------------

export interface UseFieldopsTripsOptions {
  readonly fallback?: ReadonlyArray<MobileV2Trip>;
  readonly enabled?: boolean;
  readonly query?: Omit<UseQueryOptions<ReadonlyArray<MobileV2Trip>, Error>, "queryKey" | "queryFn">;
}

// `_fallback` is unused since #600: live reads never substitute fixtures.
// It stays in the signature so existing callers keep compiling.
export function parseTripList(raw: unknown, _fallback?: ReadonlyArray<MobileV2Trip>): ReadonlyArray<MobileV2Trip> {
  // P0 audit fix #1: shape-validate so a future migration drift doesn't
  // render `undefined.name` in the UI.
  // An empty array is a legitimate "no trips today" state. A non-array,
  // or rows that are all invalid, is a malformed payload (#600).
  if (!Array.isArray(raw)) throw mobileV2MalformedPayload("resolve_fieldops_trips_v1");
  if (raw.length === 0) return Object.freeze([]);
  const out: MobileV2Trip[] = [];
  for (const r of raw) {
    if (r === null || typeof r !== "object") continue;
    const row = r as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    const origin = row.origin as Record<string, unknown> | undefined;
    const dest = row.dest as Record<string, unknown> | undefined;
    if (!origin || typeof origin.id !== "string" || typeof origin.name !== "string") continue;
    if (!dest || typeof dest.id !== "string" || typeof dest.name !== "string") continue;
    const validStages = new Set([
      "assigned",
      "gate-in",
      "loading",
      "sealed",
      "in-transit",
      "arrived",
      "gate-out",
      "reconciled",
    ]);
    const stage = typeof row.stage === "string" && validStages.has(row.stage) ? row.stage : "assigned";
    out.push(
      Object.freeze({
        id: row.id,
        leg: typeof row.leg === "string" ? row.leg : `${origin.name} → ${dest.name}`,
        driver: typeof row.driver === "string" ? row.driver : "—",
        vehicle: typeof row.vehicle === "string" ? row.vehicle : "—",
        stage: stage as MobileV2Trip["stage"],
        origin: Object.freeze({ id: origin.id, name: origin.name, latitude: readNumberField(origin, {}, ["latitude"]), longitude: readNumberField(origin, {}, ["longitude"]) }),
        dest: Object.freeze({ id: dest.id, name: dest.name, latitude: readNumberField(dest, {}, ["latitude"]), longitude: readNumberField(dest, {}, ["longitude"]) }),
        plannedDepart: typeof row.plannedDepart === "string" ? row.plannedDepart : "",
        plannedArrive: typeof row.plannedArrive === "string" ? row.plannedArrive : "",
        // 2nd-pass audit P2: default to null (not 0) so the FE renders
        // "—" for unknown ETAs instead of misleadingly showing "0m" /
        // "Now". MobileV2Trip.etaMin is typed `number | null`.
        etaMin: typeof row.etaMin === "number" && Number.isFinite(row.etaMin) ? row.etaMin : null,
        distance: typeof row.distance === "number" && Number.isFinite(row.distance) ? row.distance : null,
        totalParcels:
          typeof row.totalParcels === "number" && Number.isFinite(row.totalParcels) ? row.totalParcels : 0,
        scanned: typeof row.scanned === "number" && Number.isFinite(row.scanned) ? row.scanned : 0,
        sealNo: typeof row.sealNo === "string" ? row.sealNo : null,
        manifest: Array.isArray(row.manifest) ? Object.freeze(row.manifest as ReadonlyArray<MobileV2Trip["manifest"][number]>) : Object.freeze([]),
      }) as MobileV2Trip,
    );
  }
  if (out.length === 0) throw mobileV2MalformedPayload("resolve_fieldops_trips_v1");
  return Object.freeze(out);
}

export function useFieldopsTripsRpc(
  options: UseFieldopsTripsOptions = {},
): UseQueryResult<ReadonlyArray<MobileV2Trip>, Error> {
  const ctx = useMobileV2Rpc();
  const fallback = options.fallback ?? [];
  return useQuery<ReadonlyArray<MobileV2Trip>, Error>({
    queryKey: ["mobile-v2", "trips", ctx.activeRole],
    ...fieldopsSurfaceQuery(ctx.supabase, fallback, async (supabase) => {
      const raw = await callRpc({
        supabase,
        name: "resolve_fieldops_trips_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      });
      return parseTripList(raw);
    }),
    enabled: options.enabled ?? (ctx.activeRole === "driver" || ctx.activeRole === "loader"),
    ...options.query,
  });
}

// ---------------------------------------------------------------------------
// Sortation — bays + recent from resolve_fieldops_sortation_v1.
// ---------------------------------------------------------------------------

export interface UseFieldopsSortationOptions {
  readonly fallback: {
    readonly bays: ReadonlyArray<MobileV2SortationBay>;
    readonly recent: ReadonlyArray<MobileV2SortationInduction>;
    readonly inductedThisSession: number;
    readonly throughputPerHour: number;
    readonly minutesElapsed: number;
  };
  readonly enabled?: boolean;
}

export type MobileV2SortationEnvelope = UseFieldopsSortationOptions["fallback"];

/** #600: the resolver always emits every key; anything else is malformed. */
export function mapFieldopsSortationEnvelope(raw: unknown): MobileV2SortationEnvelope {
  const r = asRecord(raw);
  const inducted = r === null ? null : parseFiniteNumber(r.inducted);
  const throughputPerHour = r === null ? null : parseFiniteNumber(r.throughput_per_hour);
  const minutesElapsed = r === null ? null : parseFiniteNumber(r.minutes_elapsed);
  if (
    r === null || !Array.isArray(r.bays) || !Array.isArray(r.recent) ||
    inducted === null || throughputPerHour === null || minutesElapsed === null
  ) {
    throw mobileV2MalformedPayload("resolve_fieldops_sortation_v1");
  }
  return Object.freeze({
    bays: r.bays as ReadonlyArray<MobileV2SortationBay>,
    recent: r.recent as ReadonlyArray<MobileV2SortationInduction>,
    inductedThisSession: inducted,
    throughputPerHour,
    minutesElapsed,
  });
}

export function useFieldopsSortationRpc(
  options: UseFieldopsSortationOptions,
): UseQueryResult<MobileV2SortationEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2SortationEnvelope, Error>({
    queryKey: ["mobile-v2", "sortation", ctx.activeRole],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) =>
      mapFieldopsSortationEnvelope(await callRpc({
        supabase,
        schema: "api",
        name: "resolve_fieldops_sortation_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      }))),
    enabled: options.enabled ?? true,
  });
}

// ---------------------------------------------------------------------------
// Lookup — search results + recent
// ---------------------------------------------------------------------------

export interface UseFieldopsLookupOptions {
  readonly query: string;
  readonly fallback: {
    readonly records: ReadonlyArray<MobileV2LookupRecord>;
    readonly recent: ReadonlyArray<MobileV2LookupRecent>;
  };
  readonly enabled?: boolean;
}

export type MobileV2LookupEnvelope = UseFieldopsLookupOptions["fallback"];

/** #600: `records` and `recent` are always lists; anything else is malformed. */
export function mapFieldopsLookupEnvelope(raw: unknown): MobileV2LookupEnvelope {
  const r = asRecord(raw);
  if (r === null || !Array.isArray(r.records) || !Array.isArray(r.recent)) {
    throw mobileV2MalformedPayload("resolve_fieldops_lookup_v1");
  }
  return Object.freeze({
    records: r.records as ReadonlyArray<MobileV2LookupRecord>,
    recent: r.recent as ReadonlyArray<MobileV2LookupRecent>,
  });
}

export function useFieldopsLookupRpc(
  options: UseFieldopsLookupOptions,
): UseQueryResult<MobileV2LookupEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2LookupEnvelope, Error>({
    queryKey: ["mobile-v2", "lookup", ctx.activeRole, options.query],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) =>
      mapFieldopsLookupEnvelope(await callRpc({
        supabase,
        name: "resolve_fieldops_lookup_v1",
        params: {
          p_active_role: ctx.activeRole,
          p_context: ctx.policyContext ?? {},
          p_query: options.query,
        },
      }))),
    enabled: options.enabled ?? ctx.activeRole !== "supervisor",
  });
}

// ---------------------------------------------------------------------------
// Wallet — driver pay/earnings aggregator. Stubbed until
// resolve_fieldops_wallet_v1 lands; returns fallback so the preview
// renders against placeholder env.
// ---------------------------------------------------------------------------

export interface UseFieldopsWalletOptions {
  readonly fallback: MobileV2WalletEnvelope;
  readonly enabled?: boolean;
}

export interface MobileV2WalletEnvelope {
  readonly wallet: MobileV2WalletBalance;
  readonly week: ReadonlyArray<MobileV2WalletWeekBar>;
  readonly breakdown: ReadonlyArray<MobileV2WalletBreakdownRow>;
  readonly latestWithdrawal?: MobileV2WalletWithdrawal | null;
}

export function useFieldopsWalletRpc(
  options: UseFieldopsWalletOptions,
): UseQueryResult<MobileV2WalletEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  const enabled = options.enabled ?? true;
  return useQuery<MobileV2WalletEnvelope, Error>({
    queryKey: ["mobile-v2", "wallet", ctx.activeRole],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) => {
      const raw = await callRpc({
        supabase,
        name: "resolve_fieldops_wallet_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      });
      return mapFieldopsWalletEnvelope(raw);
    }),
    enabled,
  });
}

function optionalText<K extends string>(key: K, raw: unknown): Partial<Record<K, string>> {
  const text = asNonEmpty(raw);
  return text === null ? {} : ({ [key]: text } as Record<K, string>);
}

// A server from before the wallet named its currency only counted this one.
function parseMobileV2WalletCurrency(raw: unknown): string {
  return typeof raw === "string" && /^[A-Z]{3}$/.test(raw) ? raw : MOBILE_V2_LEGACY_WALLET_CURRENCY;
}

function parseWalletWithdrawal(raw: unknown): MobileV2WalletWithdrawal | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const decisionLogId = typeof r.decision_log_id === "string" ? r.decision_log_id.trim() : "";
  const requestId = typeof r.request_id === "string" ? r.request_id.trim() : "";
  if (decisionLogId.length === 0 || requestId.length === 0) return null;
  return Object.freeze({
    decisionLogId,
    requestId,
    state: typeof r.state === "string" && r.state.trim().length > 0 ? r.state : "requested",
    amountSar: parseFiniteNumber(r.amount_sar) ?? 0,
    currency: parseMobileV2WalletCurrency(r.currency),
    requestedAt:
      typeof r.requested_at === "string" && r.requested_at.trim().length > 0
        ? r.requested_at
        : null,
    ...optionalText("reason", r.reason),
    ...optionalText("paymentReference", r.payment_reference),
  });
}

// `_fallback` is unused since #600: a malformed live wallet is an error,
// never fixture money. It stays in the signature so callers keep compiling.
export function mapFieldopsWalletEnvelope(
  raw: unknown,
  _fallback?: MobileV2WalletEnvelope,
): MobileV2WalletEnvelope {
  const r = asRecord(raw);
  const w = r === null ? null : asRecord(r.wallet);
  const balanceSar = w === null ? null : parseFiniteNumber(w.balance_sar);
  const weekToDateSar = w === null ? null : parseFiniteNumber(w.week_to_date_sar);
  if (
    r === null || w === null || balanceSar === null || weekToDateSar === null ||
    !Array.isArray(r.week) || !Array.isArray(r.breakdown)
  ) {
    throw mobileV2MalformedPayload("resolve_fieldops_wallet_v1");
  }
  const wallet: MobileV2WalletBalance = Object.freeze({
    balanceSar,
    weekToDateSar,
    postsToBankLabel: typeof w.posts_to_bank_label === "string" ? w.posts_to_bank_label : "",
    currency: parseMobileV2WalletCurrency(w.currency),
  });
  return Object.freeze({
    wallet,
    week: r.week as ReadonlyArray<MobileV2WalletWeekBar>,
    breakdown: r.breakdown as ReadonlyArray<MobileV2WalletBreakdownRow>,
    latestWithdrawal: parseWalletWithdrawal(r.latest_withdrawal),
  });
}

export function mobileV2WalletWithdrawalMatchesWrite(
  latestWithdrawal: MobileV2WalletWithdrawal | null | undefined,
  write: MobileV2WriteEnvelope,
  amountSar: number,
): boolean {
  if (latestWithdrawal === null || latestWithdrawal === undefined) return false;
  const requestId = typeof write.request_id === "string" ? write.request_id : null;
  return (
    latestWithdrawal.decisionLogId === write.decision_log_id &&
    (requestId === null || latestWithdrawal.requestId === requestId) &&
    latestWithdrawal.amountSar === amountSar
  );
}

export function mobileV2CashDropMatchesWrite(
  latestDrop: MobileV2CashDropLastDrop | null | undefined,
  write: MobileV2WriteEnvelope,
  expectedSar: number,
  actualSar: number,
  photoId?: string | null,
): boolean {
  if (latestDrop === null || latestDrop === undefined) return false;
  const expectedPhotoId =
    typeof photoId === "string" && photoId.trim().length > 0 ? photoId.trim() : null;
  return (
    latestDrop.decisionLogId === write.decision_log_id &&
    latestDrop.expectedSar === expectedSar &&
    latestDrop.actualSar === actualSar &&
    (write.currency === undefined || latestDrop.currency === write.currency) &&
    latestDrop.varianceSar === actualSar - expectedSar &&
    (
      expectedPhotoId === null ||
      (
        latestDrop.photoId === expectedPhotoId &&
        latestDrop.photoArtifactRegistered === true
      )
    )
  );
}

// ---------------------------------------------------------------------------
// Returns — driver returns failed/RTO stops to hub, from
// resolve_fieldops_returns_v1.
// ---------------------------------------------------------------------------

export interface UseFieldopsReturnsOptions {
  readonly fallback: {
    readonly failed: ReadonlyArray<MobileV2ReturnsStop>;
    readonly returned: ReadonlyArray<MobileV2ReturnsRtoStop>;
    /** Cash collected today (currency-agnostic raw amount). */
    readonly codCollected: number;
    /** Recorded ISO currency code, if present. */
    readonly currency?: string;
  };
}

export type MobileV2ReturnsEnvelope = UseFieldopsReturnsOptions["fallback"];

function parseMobileV2ReturnsFailedStop(row: unknown): MobileV2ReturnsStop | null {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  const id = asNonEmpty(r.id);
  const customer = asNonEmpty(r.customer);
  if (id === null || customer === null) return null;
  return Object.freeze({
    id,
    seq: asJsonNumber(r.seq) ?? 0,
    customer,
    addr: asNonEmpty(r.addr) ?? "",
    parcels: asJsonNumber(r.parcels) ?? 1,
    failReason: asNonEmpty(r.failReason ?? r.fail_reason) ?? "Return required",
  });
}

function parseMobileV2ReturnsReturnedStop(row: unknown): MobileV2ReturnsRtoStop | null {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  const id = asNonEmpty(r.id);
  const customer = asNonEmpty(r.customer);
  if (id === null || customer === null) return null;
  const stopId = asNonEmpty(r.stopId ?? r.stop_id);
  const base = {
    id,
    customer,
    parcels: asJsonNumber(r.parcels) ?? 1,
  };
  return Object.freeze(stopId === null ? base : { ...base, stopId });
}

// #600: a non-list, or a non-empty list with no valid row, is malformed.
function parseMobileV2ReturnsList<T>(value: unknown, parseRow: (row: unknown) => T | null): ReadonlyArray<T> {
  if (!Array.isArray(value)) throw mobileV2MalformedPayload("resolve_fieldops_returns_v1");
  const out = value.map(parseRow).filter((item): item is T => item !== null);
  if (value.length > 0 && out.length === 0) throw mobileV2MalformedPayload("resolve_fieldops_returns_v1");
  return Object.freeze(out);
}

// `_fallback` is unused since #600: a malformed live payload is an error,
// never fixture returns. It stays so existing callers keep compiling.
export function mapFieldopsReturnsEnvelope(
  raw: unknown,
  _fallback?: MobileV2ReturnsEnvelope,
): MobileV2ReturnsEnvelope {
  const r = asRecord(raw);
  const codCollected = r === null ? null : parseFiniteNumber(r.cod_collected ?? r.cod_collected_sar);
  if (r === null || codCollected === null) throw mobileV2MalformedPayload("resolve_fieldops_returns_v1");
  return Object.freeze({
    failed: parseMobileV2ReturnsList(r.failed, parseMobileV2ReturnsFailedStop),
    returned: parseMobileV2ReturnsList(r.returned, parseMobileV2ReturnsReturnedStop),
    codCollected,
    ...(typeof r.currency === "string" && r.currency.length > 0 ? { currency: r.currency } : {}),
  });
}

export function findMobileV2ReturnedStopAfterMark(
  returned: ReadonlyArray<MobileV2ReturnsRtoStop>,
  write: MobileV2WriteEnvelope,
  stopId: string,
): MobileV2ReturnsRtoStop | null {
  const returnedId = `RTO-${stopId.slice(0, 8)}`;
  const writeStopId =
    typeof write.stop_id === "string" && write.stop_id.trim().length > 0
      ? write.stop_id
      : null;
  if (writeStopId !== null && writeStopId !== stopId) return null;
  return (
    returned.find((row) => row.stopId === stopId || row.id === returnedId) ?? null
  );
}

export function useFieldopsReturnsRpc(
  options: UseFieldopsReturnsOptions,
): UseQueryResult<UseFieldopsReturnsOptions["fallback"], Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<UseFieldopsReturnsOptions["fallback"], Error>({
    queryKey: ["mobile-v2", "returns", ctx.activeRole],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) =>
      mapFieldopsReturnsEnvelope(await callRpc({
        supabase,
        name: "resolve_fieldops_returns_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      }))),
  });
}

// ---------------------------------------------------------------------------
// Hub pickup — counter staff queue from resolve_fieldops_hub_pickup_v1.
// ---------------------------------------------------------------------------

export interface UseFieldopsHubPickupOptions {
  readonly fallback: ReadonlyArray<MobileV2HubPickupQueueItem>;
}

export function parseHubPickupList(raw: unknown): ReadonlyArray<MobileV2HubPickupQueueItem> {
  // P0 audit fix: shape-validate RPC payload before exposing to UI.
  // Empty array is a legitimate "queue empty" state. A non-array, or rows
  // that are all invalid, is a malformed payload (#600).
  if (!Array.isArray(raw)) throw mobileV2MalformedPayload("resolve_fieldops_hub_pickup_v1");
  if (raw.length === 0) return Object.freeze([]);
  const out: MobileV2HubPickupQueueItem[] = [];
  for (const r of raw) {
    if (r === null || typeof r !== "object") continue;
    const row = r as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    if (typeof row.customer !== "string") continue;
    out.push(
      Object.freeze({
        id: row.id,
        customer: row.customer,
        phone: typeof row.phone === "string" ? row.phone : "—",
        parcels: typeof row.parcels === "number" && Number.isFinite(row.parcels) ? Math.max(0, Math.round(row.parcels)) : 0,
        codSar: typeof row.codSar === "number" && Number.isFinite(row.codSar) ? Math.max(0, row.codSar) : 0,
        codCurrency: typeof row.codCurrency === "string" ? row.codCurrency : undefined,
        hasReleasePermission: row.hasReleasePermission === true || row.canRelease === true,
        canRelease: row.canRelease === true,
        codeIssue: typeof row.codeIssue === "string" && Object.hasOwn(getStrings("en").hubPickup.codeIssues, row.codeIssue)
          ? row.codeIssue as MobileV2HubPickupQueueItem["codeIssue"]
          : undefined,
        canRetryCode: row.canRetryCode === true,
        codeReissueDispatchId: asNonEmpty(row.codeReissueDispatchId) ?? undefined,
        codeRecoveryChallengeId: row.codeIssue === "code_locked"
          ? asNonEmpty(row.codeRecoveryChallengeId) ?? undefined : undefined,
        codePending: row.codePending === true,
        heldDays: typeof row.heldDays === "number" && Number.isFinite(row.heldDays) ? Math.max(0, Math.round(row.heldDays)) : 0,
        priority: row.priority === "high" ? "high" : "normal",
      }) as MobileV2HubPickupQueueItem,
    );
  }
  if (out.length === 0) throw mobileV2MalformedPayload("resolve_fieldops_hub_pickup_v1");
  return Object.freeze(out);
}

export function useFieldopsHubPickupRpc(
  options: UseFieldopsHubPickupOptions,
): UseQueryResult<ReadonlyArray<MobileV2HubPickupQueueItem>, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<ReadonlyArray<MobileV2HubPickupQueueItem>, Error>({
    queryKey: ["mobile-v2", "hub-pickup", ctx.activeRole, ctx.policyContext ?? null],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) => {
      const limit = 100;
      const items = new Map<string, MobileV2HubPickupQueueItem>();
      for (let offset = 0;; offset += limit) {
        const page = parseHubPickupList(await callRpc({
          supabase,
          schema: "api",
          name: "resolve_fieldops_hub_pickup_v1",
          params: { p_active_role: ctx.activeRole, p_context: { offset, limit } },
        }));
        for (const item of page) items.set(item.id, item);
        if (page.length < limit) {
          const result = Object.freeze([...items.values()]);
          const scope = mobileV2BatchScopeFromPolicyContext(ctx.policyContext);
          if (ctx.batchCache !== undefined && scope !== null) {
            await persistMobileV2BatchSnapshot({
              cache: ctx.batchCache,
              scope,
              collection: "hub-pickup",
              records: result.map((item) => ({
                id: item.id,
                idempotencyKey: `hub-pickup:${item.id}`,
                payload: item,
              })),
            }).catch(() => undefined);
          }
          return result;
        }
      }
    }),
  });
}

// ---------------------------------------------------------------------------
// Hold queue — exceptions awaiting decision, from resolve_fieldops_hold_v1.
// ---------------------------------------------------------------------------

export interface UseFieldopsHoldOptions {
  readonly fallback: ReadonlyArray<MobileV2HoldItem>;
}

export function parseHoldList(raw: unknown): ReadonlyArray<MobileV2HoldItem> {
  // P0 audit fix: shape-validate RPC payload before exposing to UI.
  // Empty array is a legitimate "no exceptions" state. A non-array, or
  // rows that are all invalid, is a malformed payload (#600).
  if (!Array.isArray(raw)) throw mobileV2MalformedPayload("resolve_fieldops_hold_v1");
  if (raw.length === 0) return Object.freeze([]);
  const validReasons = new Set(["addr", "damage", "wrong_route", "other"]);
  const out: MobileV2HoldItem[] = [];
  for (const r of raw) {
    if (r === null || typeof r !== "object") continue;
    const row = r as Record<string, unknown>;
    const id = asNonEmpty(row.id ?? row.hold_id);
    const parcel = asNonEmpty(row.parcel ?? row.parcel_id);
    if (id === null || parcel === null) continue;
    const reason =
      typeof row.reason === "string" && validReasons.has(row.reason)
        ? (row.reason as MobileV2HoldItem["reason"])
        : "other";
    const atMs = asFiniteNumber(row.atMs ?? row.at_ms);
    out.push(
      Object.freeze({
        id,
        parcel,
        reason,
        note: typeof row.note === "string" ? row.note : "",
        canDecide: row.can_decide === true,
        atMs: atMs !== null ? atMs : Date.now(),
      }) as MobileV2HoldItem,
    );
  }
  if (out.length === 0) throw mobileV2MalformedPayload("resolve_fieldops_hold_v1");
  return Object.freeze(out);
}

export function useFieldopsHoldRpc(
  options: UseFieldopsHoldOptions,
): UseQueryResult<ReadonlyArray<MobileV2HoldItem>, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<ReadonlyArray<MobileV2HoldItem>, Error>({
    queryKey: ["mobile-v2", "hold", ctx.activeRole],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) =>
      parseHoldList(await callRpc({
        supabase,
        schema: "api",
        name: "resolve_fieldops_hold_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      }))),
  });
}

// ---------------------------------------------------------------------------
// Cash drop — driver drops collected COD at the hub. Stubbed against
// resolve_fieldops_cash_drop_v1; returns fallback envelope otherwise.
// expectedSar is policy-resolved via mobile_cash_policy upstream.
// ---------------------------------------------------------------------------

export interface UseFieldopsCashDropOptions {
  readonly fallback: MobileV2CashDropEnvelope;
  readonly enabled?: boolean;
  readonly routeRunId?: string | null;
}

export function useFieldopsCashDropRpc(
  options: UseFieldopsCashDropOptions,
): UseQueryResult<MobileV2CashDropEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  const enabled = options.enabled ?? true;
  return useQuery<MobileV2CashDropEnvelope, Error>({
    queryKey: ["mobile-v2", "cash-drop", ctx.activeRole, options.routeRunId ?? null],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) => {
      const raw = await callRpc({
        supabase,
        name: "resolve_fieldops_cash_drop_v1",
        params: {
          p_active_role: ctx.activeRole,
          p_context: { ...ctx.policyContext, route_run_id: options.routeRunId ?? null },
        },
      });
      return mapFieldopsCashDropEnvelope(raw);
    }),
    enabled,
  });
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCashDropLastDrop(raw: unknown): MobileV2CashDropLastDrop | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const decisionLogId = typeof r.decision_log_id === "string" ? r.decision_log_id : null;
  if (decisionLogId === null || decisionLogId.trim().length === 0) return null;
  const currency = r.currency;
  if (currency !== undefined && (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency))) {
    throw mobileV2MalformedPayload("resolve_fieldops_cash_drop_v1");
  }
  return Object.freeze({
    decisionLogId,
    state: typeof r.state === "string" && r.state.trim().length > 0 ? r.state : "submitted",
    expectedSar: parseFiniteNumber(r.expected_sar) ?? 0,
    actualSar: parseFiniteNumber(r.actual_sar) ?? 0,
    varianceSar: parseFiniteNumber(r.variance_sar) ?? 0,
    ...(currency === undefined ? {} : { currency }),
    supervisorName:
      typeof r.supervisor_name === "string" && r.supervisor_name.trim().length > 0
        ? r.supervisor_name
        : null,
    submittedAt:
      typeof r.submitted_at === "string" && r.submitted_at.trim().length > 0
        ? r.submitted_at
        : null,
    photoId:
      typeof r.photo_id === "string" && r.photo_id.trim().length > 0
        ? r.photo_id
        : null,
    photoArtifactRegistered:
      typeof r.photo_artifact_registered === "boolean"
        ? r.photo_artifact_registered
        : null,
    photoStorageKey:
      typeof r.photo_storage_key === "string" && r.photo_storage_key.trim().length > 0
        ? r.photo_storage_key
        : null,
  });
}

// `_fallback` is unused since #600: a malformed live cash drop is an
// error, never fixture money. It stays so existing callers keep compiling.
export function mapFieldopsCashDropEnvelope(
  raw: unknown,
  _fallback?: MobileV2CashDropEnvelope,
): MobileV2CashDropEnvelope {
  const r = asRecord(raw);
  const expectedSar = r === null ? null : parseFiniteNumber(r.expected_sar);
  if (r === null || expectedSar === null || typeof r.safe_location !== "string") {
    throw mobileV2MalformedPayload("resolve_fieldops_cash_drop_v1");
  }
  const expectedCurrency = r.expected_currency;
  if (expectedCurrency != null && (typeof expectedCurrency !== "string" || !/^[A-Z]{3}$/.test(expectedCurrency))) {
    throw mobileV2MalformedPayload("resolve_fieldops_cash_drop_v1");
  }
  const routeCashTotals = r.route_cash_totals;
  if (routeCashTotals !== undefined && !Array.isArray(routeCashTotals)) {
    throw mobileV2MalformedPayload("resolve_fieldops_cash_drop_v1");
  }
  return Object.freeze({
    expectedSar,
    ...(expectedCurrency === undefined ? {} : { expectedCurrency }),
    routeCashTotals: (routeCashTotals ?? []).map((value) => {
      const total = asRecord(value);
      const currency = total?.currency;
      const collectedAmount = parseFiniteNumber(total?.collected_amount);
      if (collectedAmount === null || (currency !== null && (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)))) {
        throw mobileV2MalformedPayload("resolve_fieldops_cash_drop_v1");
      }
      return Object.freeze({ currency, collectedAmount });
    }),
    safeLocation: r.safe_location,
    lastDrop: parseCashDropLastDrop(r.latest_drop),
  });
}

// ---------------------------------------------------------------------------
// EOR — end-of-route hand-back. Reads resolve_fieldops_eor_v1.
//
// Engineering re-audit E7 (hidden mock): the previous mapper fell the
// `routeLabel` and the entire `recon` block through to the typed fixture
// per-field. That could present fixture route/cash data as LIVE shift
// data in the production native shell and feed fabricated reconciliation
// into the REAL `submit_fieldops_eod_recon_v1` decision_log write. That
// is a fixture masquerading as production data (AGENTS.md "never hide
// mocks as production").
//
// The honest contract is now binary, like the loader/rider hooks:
//   - Preview mode (`supabase === null`) OR a genuinely-absent resolver
//     (`isMissingRpcError`) → the typed fixture fallback (a legitimate
//     showcase/offline sample).
//   - A real resolver envelope → `summary` / `checklist` / `performance_
//     note` / `routeLabel` / `recon` / `lastRecon` pass through honestly. Missing business
//     fields degrade to empty/null, never fixture data.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Settlements - driver-visible settlement batches.
//
// Reads resolve_fieldops_settlements_v1 through the API schema. Preview mode
// returns the typed fixture, but live resolver responses map honestly: empty
// arrays stay empty and malformed business fields degrade to empty/zero/null
// instead of borrowing fixture settlement data.
// ---------------------------------------------------------------------------

export interface UseFieldopsSettlementsOptions {
  readonly fallback: MobileV2SettlementLedgerEnvelope;
}

export const EMPTY_FIELDOPS_SETTLEMENTS_ENVELOPE: MobileV2SettlementLedgerEnvelope = Object.freeze({
  settlements: Object.freeze([]),
  summary: Object.freeze({
    count: 0,
    expectedAmount: 0,
    collectedAmount: 0,
    remittedAmount: 0,
    varianceAmount: 0,
    currency: null,
  }),
  readback: Object.freeze({
    source: "resolve_fieldops_settlements_v1",
    count: 0,
    resolvedAt: null,
  }),
});

function parseSettlementTimestamp(value: unknown): string | null {
  return asNonEmpty(value);
}

/** The read names a settlement that has no title after its scope code, in English. That is not a title. */
function parseSettlementTitle(value: unknown, scopeType: string, id: string): string | null {
  const title = asNonEmpty(value);
  const generated = `${scopeType.replace(/_/g, " ")} ${id.slice(0, 8)}`;
  return title === null || title.toLowerCase() === generated.toLowerCase() ? null : title;
}

function parseSettlementRow(row: unknown): MobileV2SettlementLedgerRow | null {
  const r = asRecord(row);
  if (r === null) return null;
  const id = asNonEmpty(r.id ?? r.settlement_batch_id);
  if (id === null) return null;
  const kind = asNonEmpty(r.kind) ?? "settlement";
  const scopeType = asNonEmpty(r.scope_type ?? r.scopeType) ?? "driver_shift";
  const status = asNonEmpty(r.status) ?? "open";
  const currency = asNonEmpty(r.currency);
  const expectedAmount = asFiniteNumber(r.expected_amount ?? r.expectedAmount) ?? 0;
  const collectedAmount = asFiniteNumber(r.collected_amount ?? r.collectedAmount) ?? 0;
  const remittedAmount = asFiniteNumber(r.remitted_amount ?? r.remittedAmount) ?? 0;
  const varianceAmount =
    asFiniteNumber(r.variance_amount ?? r.varianceAmount) ?? collectedAmount - expectedAmount;
  const windowStart = parseSettlementTimestamp(r.window_start_at ?? r.windowStartAt);
  const windowEnd = parseSettlementTimestamp(r.window_end_at ?? r.windowEndAt);
  return Object.freeze({
    id,
    title: parseSettlementTitle(r.title, scopeType, id),
    kind,
    scopeType,
    status,
    expectedAmount,
    collectedAmount,
    remittedAmount,
    varianceAmount,
    currency,
    windowLabel: asNonEmpty(r.window_label ?? r.windowLabel),
    windowStart,
    windowEnd,
    updatedAt: parseSettlementTimestamp(r.updated_at ?? r.updatedAt),
  });
}

function parseSettlementSummary(
  value: unknown,
  rows: ReadonlyArray<MobileV2SettlementLedgerRow>,
): MobileV2SettlementLedgerSummary {
  const r = asRecord(value);
  const currency =
    asNonEmpty(r?.currency) ??
    rows.find((row) => row.currency !== null)?.currency ??
    null;
  return Object.freeze({
    count: Math.max(
      0,
      Math.round(asFiniteNumber(r?.count) ?? rows.length),
    ),
    expectedAmount:
      asFiniteNumber(r?.expected_amount ?? r?.expectedAmount) ??
      rows.reduce((total, row) => total + row.expectedAmount, 0),
    collectedAmount:
      asFiniteNumber(r?.collected_amount ?? r?.collectedAmount) ??
      rows.reduce((total, row) => total + row.collectedAmount, 0),
    remittedAmount:
      asFiniteNumber(r?.remitted_amount ?? r?.remittedAmount) ??
      rows.reduce((total, row) => total + row.remittedAmount, 0),
    varianceAmount:
      asFiniteNumber(r?.variance_amount ?? r?.varianceAmount) ??
      rows.reduce((total, row) => total + row.varianceAmount, 0),
    currency,
  });
}

function parseSettlementReadback(
  value: unknown,
  rows: ReadonlyArray<MobileV2SettlementLedgerRow>,
): MobileV2SettlementLedgerReadback {
  const r = asRecord(value);
  return Object.freeze({
    source: asNonEmpty(r?.source) ?? EMPTY_FIELDOPS_SETTLEMENTS_ENVELOPE.readback.source,
    count: Math.max(0, Math.round(asFiniteNumber(r?.count) ?? rows.length)),
    resolvedAt: asNonEmpty(r?.resolved_at ?? r?.resolvedAt),
  });
}

export function mapFieldopsSettlementsEnvelope(
  raw: unknown,
): MobileV2SettlementLedgerEnvelope {
  const r = asRecord(raw);
  if (r === null) return EMPTY_FIELDOPS_SETTLEMENTS_ENVELOPE;
  const rows = Array.isArray(r.settlements)
    ? Object.freeze(
        r.settlements
          .map(parseSettlementRow)
          .filter((row): row is MobileV2SettlementLedgerRow => row !== null),
      )
    : Object.freeze([]);
  return Object.freeze({
    settlements: rows,
    summary: parseSettlementSummary(r.summary, rows),
    readback: parseSettlementReadback(r.readback, rows),
  });
}

export function resolveFieldopsSettlementsDisplayEnvelope(
  data: MobileV2SettlementLedgerEnvelope | undefined,
  fallback: MobileV2SettlementLedgerEnvelope,
  isShowcase: boolean,
): MobileV2SettlementLedgerEnvelope {
  if (data !== undefined) return data;
  return isShowcase ? fallback : EMPTY_FIELDOPS_SETTLEMENTS_ENVELOPE;
}

export function useFieldopsSettlementsRpc(
  options: UseFieldopsSettlementsOptions,
): UseQueryResult<MobileV2SettlementLedgerEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2SettlementLedgerEnvelope, Error>({
    queryKey: ["mobile-v2", "settlements", ctx.activeRole, ctx.policyContext ?? null],
    queryFn: async () => {
      if (isPreviewMode(ctx.supabase)) return options.fallback;
      const raw = await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name: "resolve_fieldops_settlements_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      });
      return mapFieldopsSettlementsEnvelope(raw);
    },
  });
}

export interface UseFieldopsEorOptions {
  readonly fallback: MobileV2EorEnvelope;
  readonly routeRunId?: string | null;
  readonly enabled?: boolean;
}

function mapEorCashByCurrency(value: unknown): ReadonlyArray<MobileV2EorCash> | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const totals: MobileV2EorCash[] = [];
  for (const entry of value) {
    const row = asRecord(entry);
    const currency = row?.currency;
    const declared = asJsonNumber(row?.declared);
    const counted = asJsonNumber(row?.counted);
    if (
      typeof currency !== "string" || !/^[A-Z]{3}$/u.test(currency) || seen.has(currency) ||
      declared === null || declared < 0 ||
      (row?.counted !== null && (counted === null || counted < 0))
    ) return null;
    seen.add(currency);
    totals.push({ currency, declared, counted });
  }
  return totals;
}

/**
 * Pure mapper for the `resolve_fieldops_eor_v1` envelope. `raw` is the
 * resolver response; `fallback` supplies only the typed shape for the
 * shape-tolerant `summary` / `checklist` reads (the resolver always emits
 * those). Every other business field is read honestly — `routeLabel`
 * degrades to "" and `recon` / `lastRecon` to `null` when the resolver
 * omits them, NEVER to fixture business data. Exported for direct unit
 * testing of the E7 honest-degrade contract without a react-query harness.
 */
export function mapFieldopsEorEnvelope(
  raw: unknown,
  _fallback?: MobileV2EorEnvelope,
): MobileV2EorEnvelope {
  // #600: the resolver always emits summary + checklist; without them the
  // payload is malformed and the screen shows its error state, not fixtures.
  const r = asRecord(raw);
  if (r === null || asRecord(r.summary) === null || !Array.isArray(r.checklist)) {
    throw mobileV2MalformedPayload("resolve_fieldops_eor_v1");
  }
  const reconRaw =
    r.recon !== null && typeof r.recon === "object"
      ? (r.recon as Record<string, unknown>)
      : null;
  const lastReconRaw = asRecord(r.last_recon);
  // A recon block is honoured only when the resolver supplies EVERY
  // numeric/string input. A partial object would mean fabricating the
  // rest, so it degrades to null instead of fixture values.
  const recon: MobileV2EorRecon | null =
    reconRaw !== null &&
    asJsonNumber(reconRaw.parcels_count) !== null &&
    asJsonNumber(reconRaw.mismatch_count) !== null &&
    asJsonNumber(reconRaw.cash_declared) !== null &&
    asJsonNumber(reconRaw.cash_counted) !== null &&
    typeof reconRaw.wallet_status === "string"
      ? (() => {
          const routeRunId = asNonEmpty(reconRaw.route_run_id);
          const legacyCashCounted = asJsonNumber(reconRaw.legacy_cash_counted);
          const base = {
            parcelsCount: asJsonNumber(reconRaw.parcels_count) ?? 0,
            mismatchCount: asJsonNumber(reconRaw.mismatch_count) ?? 0,
            cashDeclared: asJsonNumber(reconRaw.cash_declared) ?? 0,
            cashCounted: asJsonNumber(reconRaw.cash_counted) ?? 0,
            walletStatus: reconRaw.wallet_status,
            ...("cash_by_currency" in reconRaw
              ? { cashByCurrency: mapEorCashByCurrency(reconRaw.cash_by_currency) }
              : {}),
          };
          return Object.freeze({
            ...base,
            ...(routeRunId === null ? {} : { routeRunId }),
            ...(legacyCashCounted === null ? {} : { legacyCashCounted }),
          });
        })()
      : null;
  const lastRecon: MobileV2EorLastRecon | null =
    lastReconRaw !== null &&
    asNonEmpty(lastReconRaw.decision_log_id) !== null &&
    asNonEmpty(lastReconRaw.state) !== null &&
    asJsonNumber(lastReconRaw.parcels_count) !== null &&
    asJsonNumber(lastReconRaw.mismatch_count) !== null &&
    asJsonNumber(lastReconRaw.cash_declared) !== null &&
    asJsonNumber(lastReconRaw.cash_counted) !== null &&
    asJsonNumber(lastReconRaw.cash_variance) !== null &&
    asNonEmpty(lastReconRaw.wallet_status) !== null
      ? (() => {
          const routeRunId = asNonEmpty(lastReconRaw.route_run_id);
          const legacyCashCounted = asJsonNumber(lastReconRaw.legacy_cash_counted);
          const base = {
            decisionLogId: asNonEmpty(lastReconRaw.decision_log_id) ?? "",
            state: asNonEmpty(lastReconRaw.state) ?? "",
            parcelsCount: asJsonNumber(lastReconRaw.parcels_count) ?? 0,
            mismatchCount: asJsonNumber(lastReconRaw.mismatch_count) ?? 0,
            cashDeclared: asJsonNumber(lastReconRaw.cash_declared) ?? 0,
            cashCounted: asJsonNumber(lastReconRaw.cash_counted) ?? 0,
            cashVariance: asJsonNumber(lastReconRaw.cash_variance) ?? 0,
            walletStatus: asNonEmpty(lastReconRaw.wallet_status) ?? "",
            submittedAt: asNonEmpty(lastReconRaw.submitted_at),
            ...("cash_by_currency" in lastReconRaw
              ? { cashByCurrency: mapEorCashByCurrency(lastReconRaw.cash_by_currency) }
              : {}),
          };
          return Object.freeze({
            ...base,
            ...(routeRunId === null ? {} : { routeRunId }),
            ...(legacyCashCounted === null ? {} : { legacyCashCounted }),
          });
        })()
      : null;
  return Object.freeze({
    // summary / checklist are the resolver's real aggregation.
    summary: r.summary as MobileV2EorSummary,
    checklist: r.checklist as ReadonlyArray<MobileV2EorChecklistItem>,
    // performanceNote: honest null when the resolver omits it.
    performanceNote:
      typeof r.performance_note === "string" ? r.performance_note : null,
    // routeLabel: honest "" when the resolver omits it — never the fixture.
    routeLabel: typeof r.route_label === "string" ? r.route_label : "",
    // recon: honest null when the resolver omits it — never the fixture.
    recon,
    lastRecon,
  });
}

export function useFieldopsEorRpc(
  options: UseFieldopsEorOptions,
): UseQueryResult<MobileV2EorEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2EorEnvelope, Error>({
    queryKey: ["mobile-v2", "eor", ctx.activeRole, options.routeRunId ?? null],
    // #600: a missing resolver is an error in live mode, like any other
    // failed read; the fixture is a showcase sample only.
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) => {
      const raw = await callRpc({
        supabase,
        name: "resolve_fieldops_eor_v1",
        params: {
          p_active_role: ctx.activeRole,
          p_context: {
            ...(ctx.policyContext ?? {}),
            ...(options.routeRunId ? { route_run_id: options.routeRunId } : {}),
          },
        },
      });
      return mapFieldopsEorEnvelope(raw);
    }),
    enabled: options.enabled ?? ctx.activeRole === "driver",
  });
}

// ---------------------------------------------------------------------------
// Loader-home aggregator — resolve_fieldops_loader_today_v1.
//
// Audit F1 (BLOCKER): the loader "Home" tab fell through to a debug
// sandbox. The loader-today screen is now wired into PreviewBody and
// reads through this resolver; the fixture is the preview/offline
// fallback only.
//
// Engineering re-audit E1: `resolve_fieldops_loader_today_v1` now ships
// as a real RLS-safe resolver (migration 202605180000) that aggregates
// counts + the driver queue from route_runs + route_stops. Should the
// resolver be absent on a not-yet-migrated DB the hook degrades to the
// typed fixture fallback via `isMissingRpcError` instead of throwing a
// misleading server error. Genuine RLS / network failures still surface
// as an error.
//
// Engineering re-audit E6 (hidden mock): the previous per-field mapper
// fell each missing field through to the typed fixture value. Because
// the resolver ALWAYS returns `wave_label: NULL` / `bay: NULL` /
// `route_label: NULL` / `cut_off: NULL` (loader-wave assignment has no
// canonical source table by design), that per-field substitution
// unconditionally presented the fixture wave (`Bay B · Wave 3 · 06:40`),
// bay (`B-04`), route (`RT-2026-0502-A`) and cut-off (`07:30`) as LIVE
// loader-session data in the production native shell. Worse, the
// fabricated `bay` was fed into the REAL `induct_fieldops_parcel_v1`
// write as `p_bay`. That is a fixture masquerading as production data
// and violates the AGENTS.md "never hide mocks as production" contract.
//
// The honest contract is now binary, not per-field:
//   - Preview mode (`supabase === null`) OR a genuinely-absent resolver
//     (`isMissingRpcError`) → the typed fixture fallback, which is a
//     legitimate showcase/offline sample.
//   - A real resolver envelope in production → its real fields pass
//     through HONESTLY. Resolver-NULL `waveLabel` / `bay` / `routeLabel`
//     / `cutOff` degrade to neutral empty strings — NEVER fixture
//     business data. Counts default to 0; quick-action tiles (a row-
//     defined navigation surface) and the driver queue fall through to
//     [] when the resolver omits them. The loader screen / app-bar then
//     render their honest empty states, and the induction path surfaces
//     the missing bay honestly instead of writing a fabricated one.
// ---------------------------------------------------------------------------

export interface UseFieldopsLoaderTodayOptions {
  readonly fallback: MobileV2LoaderTodayEnvelope;
  readonly enabled?: boolean;
}

/**
 * Pure mapper for the `resolve_fieldops_loader_today_v1` envelope.
 *
 * `raw` is the resolver's JSON response. Every loader-session/business
 * field is read honestly: a missing/NULL field degrades to a neutral
 * empty/zero value, NEVER to fixture business data. Exported for direct
 * unit testing of the E6 honest-degrade contract without a react-query
 * harness. `_fallback` is unused since #600: showcase tiles come only
 * from `fieldopsSurfaceQuery`; it stays so existing callers keep compiling.
 */
export function mapFieldopsLoaderTodayEnvelope(
  raw: unknown,
  _fallback?: MobileV2LoaderTodayEnvelope,
): MobileV2LoaderTodayEnvelope {
  const r =
    raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return Object.freeze({
    // Identity label resolves from the real resolver (users.full_name
    // first token). Absent → neutral empty string, not the fixture name.
    greetingName: typeof r.greeting_name === "string" ? r.greeting_name : "",
    activeOpsSessionId:
      typeof r.active_ops_session_id === "string" ? r.active_ops_session_id : "",
    // Loader-wave assignment fields — honest neutral empty defaults when
    // the resolver omits them (it does, until a loader-wave source table
    // ships). They must NOT inherit the fixture wave/bay/route/cut-off.
    waveLabel: typeof r.wave_label === "string" ? r.wave_label : "",
    bay: typeof r.bay === "string" ? r.bay : "",
    routeLabel: typeof r.route_label === "string" ? r.route_label : "",
    cutOff: typeof r.cut_off === "string" ? r.cut_off : "",
    // Live counts from route_runs + route_stops — honest zero when absent.
    coldChainCount:
      typeof r.cold_chain_count === "number" ? r.cold_chain_count : 0,
    liveRoutes: typeof r.live_routes === "number" ? r.live_routes : 0,
    totalParcels: typeof r.total_parcels === "number" ? r.total_parcels : 0,
    scannedParcels:
      typeof r.scanned_parcels === "number" ? r.scanned_parcels : 0,
    driversWaiting:
      typeof r.drivers_waiting === "number" ? r.drivers_waiting : 0,
    // Quick-action tiles are a row-defined navigation surface. #600: a
    // missing or malformed tile list (or a non-object payload) gives the
    // section its error state (null), never the fixture tiles.
    quickActions: Array.isArray(r.quick_actions)
      ? (r.quick_actions as ReadonlyArray<MobileV2LoaderQuickAction>)
      : null,
    // An absent `drivers` key → empty list (honest "no queue"); only
    // fall back to [] (never the fixture queue).
    drivers: Array.isArray(r.drivers)
      ? (r.drivers as ReadonlyArray<MobileV2LoaderDriverQueueEntry>)
      : [],
  });
}

export function buildNeutralFieldopsLoaderTodayEnvelope(
  fallback: MobileV2LoaderTodayEnvelope,
): MobileV2LoaderTodayEnvelope {
  // #600: neutral means no fixture tiles either; null is the error state.
  return mapFieldopsLoaderTodayEnvelope(null, fallback);
}

export function useFieldopsLoaderTodayRpc(
  options: UseFieldopsLoaderTodayOptions,
): UseQueryResult<MobileV2LoaderTodayEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2LoaderTodayEnvelope, Error>({
    queryKey: ["mobile-v2", "loader-today", ctx.activeRole],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) => {
      let raw: unknown;
      const name = "resolve_fieldops_loader_today_v1";
      try {
        raw = await callRpc({
          supabase,
          schema: "api",
          name,
          params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
        });
      } catch (error) {
        // Resolver not migrated onto this DB yet — degrade to the neutral
        // envelope so the loader home renders. Any other error (RLS
        // denial, network fault) is re-thrown for the error card.
        if (isMissingRpcError(error, `api.${name}`)) return buildNeutralFieldopsLoaderTodayEnvelope(options.fallback);
        throw error;
      }
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw mobileV2MalformedPayload(name);
      }
      // A real resolver response — map it honestly. Resolver-NULL
      // wave/bay/route/cut-off degrade to "", never the fixture values.
      return mapFieldopsLoaderTodayEnvelope(raw, options.fallback);
    }),
    enabled: options.enabled ?? ctx.activeRole === "loader",
  });
}

// ---------------------------------------------------------------------------
// Rider-home aggregator — resolve_fieldops_rider_today_v1.
//
// Audit F1 (BLOCKER): the rider "Home" tab now renders the real
// rider-today screen, resolver-backed with a preview/offline fallback.
//
// Engineering re-audit E1: `resolve_fieldops_rider_today_v1` ships as a
// real resolver (migration 202605180000) — but rider gig tickets +
// per-shift earnings have NO canonical source table in the schema yet,
// so the resolver honestly returns the caller's resolved identity plus
// an empty/zero gig state.
//
// Engineering re-audit E5 (hidden mock): the previous per-field mapper
// fell each missing field through to the typed fixture value. Because
// the resolver ALWAYS returns `active: NULL` / `online: NULL` /
// `rating: NULL` / `shift_duration: NULL` (rider gig data has no source
// table by design), that per-field substitution unconditionally
// presented the fixture ticket (TK-7741 / Najd Coffee / +18 ﷼) as a
// LIVE delivery in the production native shell. That is a fixture
// masquerading as production data and violates the AGENTS.md
// "never hide mocks as production" contract.
//
// The honest contract is now binary, not per-field:
//   - Preview mode (`supabase === null`) → the typed fixture, a
//     legitimate showcase sample. #600: in live mode an absent resolver
//     or a non-object payload is an error state, never the fixture.
//   - A real resolver envelope in production → its real fields pass
//     through HONESTLY. `active: null` stays `null`; `online` / `rating`
//     / `shiftDuration` stay false/0/"" when the resolver omits them;
//     `earningsToday` / `tripsCompleted` stay 0. The rider screen then
//     renders its honest "No active ticket. Stand by…" empty state.
//     Business records are never substituted from the fixture behind a
//     live resolver response.
// `currency` stays null when the resolver sends none; the shell then uses
// the organization's configured currency (`useFieldopsTenantCurrency`).
// ---------------------------------------------------------------------------

export interface UseFieldopsRiderTodayOptions {
  readonly fallback: MobileV2RiderTodayEnvelope;
  readonly enabled?: boolean;
}

/**
 * Pure mapper for the `resolve_fieldops_rider_today_v1` envelope.
 *
 * `raw` is the resolver's JSON response. Every gig/business field is
 * read honestly: a missing/NULL field degrades to a neutral empty/zero
 * value, NEVER to fixture business data. Exported for direct unit testing of
 * the E5 honest-degrade contract without a react-query harness.
 */
export function mapFieldopsRiderTodayEnvelope(
  raw: unknown,
): MobileV2RiderTodayEnvelope {
  const r =
    raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return Object.freeze({
    // Identity labels resolve from the real resolver (users.full_name /
    // employee id). Absent → neutral empty string, not the fixture name.
    greetingName: typeof r.greeting_name === "string" ? r.greeting_name : "",
    employeeId: typeof r.employee_id === "string" ? r.employee_id : "",
    // Gig/business state — honest neutral defaults when the resolver
    // omits them (it does, until a rider-gig source table ships).
    online: typeof r.online === "boolean" ? r.online : false,
    earningsToday: typeof r.earnings_today === "number" ? r.earnings_today : 0,
    tripsCompleted: typeof r.trips_completed === "number" ? r.trips_completed : 0,
    rating: typeof r.rating === "number" ? r.rating : 0,
    shiftDuration: typeof r.shift_duration === "string" ? r.shift_duration : "",
    currency: asNonEmpty(r.currency),
    // `active: null` is a legitimate "no live ticket" state — preserve
    // it verbatim. Only an actual ticket object passes through.
    active:
      r.active !== undefined && r.active !== null
        ? (r.active as MobileV2RiderTicket)
        : null,
    // An absent `upcoming` key → empty list (honest "no queue"); only
    // fall back to [] (never the fixture queue).
    upcoming: Array.isArray(r.upcoming)
      ? (r.upcoming as ReadonlyArray<MobileV2RiderTicket>)
      : [],
  });
}

/**
 * #600: the rider Today state before or without a live ticket. It holds
 * no fixture data and no currency.
 */
export const MOBILE_V2_EMPTY_RIDER_TODAY: MobileV2RiderTodayEnvelope = Object.freeze({
  greetingName: "",
  employeeId: "",
  online: false,
  earningsToday: 0,
  tripsCompleted: 0,
  rating: 0,
  shiftDuration: "",
  currency: null,
  active: null,
  upcoming: Object.freeze([]),
});

/**
 * #600: the live read path. A non-object payload is malformed (an error
 * state); a resolver envelope maps honestly.
 */
export function readFieldopsRiderTodayPayload(
  raw: unknown,
): MobileV2RiderTodayEnvelope {
  if (asRecord(raw) === null) throw mobileV2MalformedPayload("resolve_fieldops_rider_today_v1");
  return mapFieldopsRiderTodayEnvelope(raw);
}

export function useFieldopsRiderTodayRpc(
  options: UseFieldopsRiderTodayOptions,
): UseQueryResult<MobileV2RiderTodayEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2RiderTodayEnvelope, Error>({
    queryKey: ["mobile-v2", "rider-today", ctx.activeRole],
    // #600: a missing resolver is an error in live mode, like any other
    // failed read; the fixture is a showcase sample only.
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) =>
      readFieldopsRiderTodayPayload(await callRpc({
        supabase,
        name: "resolve_fieldops_rider_today_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      }))),
    enabled: options.enabled ?? ctx.activeRole === "rider",
  });
}

// ---------------------------------------------------------------------------
// Supervisor-queue aggregator — resolve_fieldops_supervisor_queue_v1.
//
// Audit F1 (BLOCKER): the supervisor "Home" tab now renders the real
// approvals-queue screen, resolver-backed with a preview/offline fallback.
//
// Engineering re-audit E1: `resolve_fieldops_supervisor_queue_v1` ships
// as a real RLS-safe resolver (migration 202605180000) that unions
// route_runs awaiting review + fieldops_v2_incidents — both canonical
// tables — into the approvals queue. An empty queue is a legitimate
// "no approvals" state and is preserved verbatim (NOT replaced by the
// fixture). #600: in live mode an absent resolver, an RLS or network
// failure, or a malformed payload surfaces as an error card; the fixture
// is a showcase sample only.
// ---------------------------------------------------------------------------

export interface UseFieldopsSupervisorQueueOptions {
  readonly fallback: MobileV2SupervisorQueueEnvelope;
  readonly enabled?: boolean;
}

/**
 * #600: `queue` is always a list (an empty list is "no pending
 * approvals"); anything else is malformed. Absent labels stay empty.
 */
export function mapFieldopsSupervisorQueueEnvelope(raw: unknown): MobileV2SupervisorQueueEnvelope {
  const r = asRecord(raw);
  if (r === null || !Array.isArray(r.queue)) {
    throw mobileV2MalformedPayload("resolve_fieldops_supervisor_queue_v1");
  }
  const queue = r.queue as ReadonlyArray<MobileV2SupervisorItem>;
  return Object.freeze({
    supervisorName: typeof r.supervisor_name === "string" ? r.supervisor_name : "",
    queue,
    activeId: typeof r.active_id === "string" ? r.active_id : queue[0]?.id ?? "",
    canDecide: r.can_decide === true,
  });
}

export function useFieldopsSupervisorQueueRpc(
  options: UseFieldopsSupervisorQueueOptions,
): UseQueryResult<MobileV2SupervisorQueueEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2SupervisorQueueEnvelope, Error>({
    queryKey: ["mobile-v2", "supervisor-queue", ctx.activeRole],
    // #600: a missing resolver is an error in live mode; the fixture is a
    // showcase sample only.
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) =>
      mapFieldopsSupervisorQueueEnvelope(await callRpc({
        supabase,
        name: "resolve_fieldops_supervisor_queue_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      }))),
    enabled: options.enabled ?? ctx.activeRole === "supervisor",
  });
}

interface SubmitFieldopsSupervisorDecisionInput {
  readonly p_item_id: string;
  readonly p_action: MobileV2SupervisorAction;
  readonly p_reason: string;
  readonly p_idempotency_key: string;
}

export function useFieldopsSubmitSupervisorDecisionMutation(): UseMutationResult<
  void, Error, SubmitFieldopsSupervisorDecisionInput
> {
  const ctx = useMobileV2Rpc();
  const name = "submit_fieldops_supervisor_decision_v1";
  return useMutation<void, Error, SubmitFieldopsSupervisorDecisionInput>({
    mutationFn: async (input) => {
      const result = asRecord(await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name,
        params: { ...input },
        attestRpc: ctx.attestRpc,
      }));
      if (result?.item_id !== input.p_item_id || result.action !== input.p_action
          || !isMobileV2PersistedUuid(result.decision_log_id)) {
        throw mobileV2MalformedPayload(name);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Shell-chrome identity — resolve_fieldops_profile_v1.
//
// Engineering re-audit E3: the V2 drawer header + More screen rendered a
// hardcoded `MOBILE_V2_PREVIEW_USER` ("Khalid Al-Hashimi" / "DRV-2026-0042")
// in the production native shell. This hook binds the chrome identity to
// `resolve_fieldops_profile_v1` (migration 202605180000), which returns
// the CALLER's real name (users.full_name) + a stable display badge.
// The fixture is a showcase sample only (#600).
// ---------------------------------------------------------------------------

export interface UseFieldopsProfileOptions {
  /** Showcase identity; never shown in live mode. */
  readonly fallback: MobileV2ProfileEnvelope;
}

/**
 * #600: the resolver returns `name` and `badge` as text or NULL (NULL when
 * the caller has no org or users row) and no `currency`, so every field is
 * optional: NULL or absent stays empty. A non-object payload, or a field of
 * the wrong type, is malformed. No field is ever filled from the fixture.
 */
export function mapFieldopsProfileEnvelope(raw: unknown): MobileV2ProfileEnvelope {
  const r = asRecord(raw);
  const text = (value: unknown): string | null =>
    typeof value === "string" ? value : value === null || value === undefined ? "" : null;
  const name = r === null ? null : text(r.name);
  const badge = r === null ? null : text(r.badge);
  const currency = r === null ? null : text(r.currency);
  if (name === null || badge === null || currency === null) {
    throw mobileV2MalformedPayload("resolve_fieldops_profile_v1");
  }
  return Object.freeze(currency.length > 0 ? { name, badge, currency } : { name, badge });
}

export function useFieldopsProfileRpc(
  options: UseFieldopsProfileOptions,
): UseQueryResult<MobileV2ProfileEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2ProfileEnvelope, Error>({
    queryKey: ["mobile-v2", "profile", ctx.activeRole],
    ...fieldopsSurfaceQuery(ctx.supabase, options.fallback, async (supabase) =>
      mapFieldopsProfileEnvelope(await callRpc({
        supabase,
        name: "resolve_fieldops_profile_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      }))),
  });
}

// ---------------------------------------------------------------------------
// Stop detail — resolve_fieldops_stop_detail_v1
//
// Engineering audit B2 (BLOCKER): the V2 stop screen rendered off a
// hardcoded `{...SAMPLE_STOP}` spread + inline parcel/proof literals
// that were never RPC-bound. `resolve_fieldops_stop_detail_v1` (migration
// 202605131300) returns a single JSONB envelope whose keys map 1:1 to
// `MobileV2StopDetail`; this hook binds the production shell to it, with
// the fixture engaged only as the preview/offline fallback.
// ---------------------------------------------------------------------------

export interface UseFieldopsStopDetailOptions {
  /**
   * Stop id to resolve. A canonical UUID is sent to the RPC. In live mode
   * any other id (or `null`) keeps the read idle: the RPC rejects a
   * non-UUID `p_stop_id` with SQLSTATE 22P02.
   */
  readonly stopId: string | null;
  /** Showcase stop, used only in preview mode (#600). */
  readonly fallback: MobileV2StopDetail;
  /** Pass-through useQuery overrides. */
  readonly query?: Omit<UseQueryOptions<MobileV2StopDetail, Error>, "queryKey" | "queryFn">;
}

/**
 * Parse the `resolve_fieldops_stop_detail_v1` envelope into a
 * `MobileV2StopDetail`. #600: nothing is filled from the demo stop. The
 * resolver always builds the required keys (it strips only NULLs, and
 * each required value is NOT NULL or COALESCEd), so a missing or
 * wrong-typed required key is a malformed payload. Required: `id`,
 * `seq`, `customerInitials`, `customerName`, `trackingCode`, `stopType`,
 * `hazards`, `addressLines`, `parcels`, `proofChecklist`, `timeline`,
 * `etaMinutes`, `distanceKm`, `window` (`window` may be empty). Optional,
 * empty when absent: `customerPhone`, `addressNote`, `parcelsTotalLabel`,
 * `stopCount`, `cod`, `paymentCollection` (`meta` is not read).
 */
export function parseMobileV2StopDetailEnvelope(raw: unknown): MobileV2StopDetail {
  const r = asRecord(raw);
  if (r === null) throw mobileV2MalformedPayload("resolve_fieldops_stop_detail_v1");
  const str = (key: string): string | null => (typeof r[key] === "string" ? (r[key] as string) : null);
  const num = (key: string): number | null =>
    typeof r[key] === "number" && Number.isFinite(r[key]) ? (r[key] as number) : null;
  const arr = <T,>(key: string): ReadonlyArray<T> | null =>
    Array.isArray(r[key]) ? Object.freeze(r[key] as ReadonlyArray<T>) : null;
  const id = str("id");
  const seq = num("seq");
  const customerInitials = str("customerInitials");
  const customerName = str("customerName");
  const trackingCode = str("trackingCode");
  const stopTypeRaw = str("stopType");
  const hazards = arr<MobileV2StopDetail["hazards"][number]>("hazards");
  const etaMinutes = num("etaMinutes");
  const distanceKm = num("distanceKm");
  const window = str("window");
  const addressLines = arr<string>("addressLines");
  const rawParcels = arr<unknown>("parcels");
  const proofChecklist = arr<MobileV2StopDetail["proofChecklist"][number]>("proofChecklist");
  const timeline = arr<MobileV2StopDetail["timeline"][number]>("timeline");
  if (
    id === null || id.length === 0 || seq === null || customerInitials === null || customerName === null
    || trackingCode === null || stopTypeRaw === null || stopTypeRaw.length === 0 || hazards === null
    || etaMinutes === null || distanceKm === null || window === null || addressLines === null
    || rawParcels === null || proofChecklist === null || timeline === null
  ) {
    throw mobileV2MalformedPayload("resolve_fieldops_stop_detail_v1");
  }
  const parcels = Object.freeze(
    rawParcels.map((entry): MobileV2StopDetail["parcels"][number] => {
      const row = asRecord(entry);
      if (row === null) return entry as MobileV2StopDetail["parcels"][number];
      const next: Record<string, unknown> = { ...row };
      if ("state" in row) {
        const state = asNonEmpty(row.state);
        if (state !== null) next.state = state;
        else delete next.state;
      }
      if ("reason_code" in row) {
        next.reason_code = asNonEmpty(row.reason_code);
      }
      if ("closed_at" in row) {
        next.closed_at = asNonEmpty(row.closed_at);
      }
      if ("hold_id" in row) {
        next.hold_id = asNonEmpty(row.hold_id);
      }
      if ("hold_status" in row) {
        next.hold_status = asNonEmpty(row.hold_status);
      }
      return Object.freeze(next) as unknown as MobileV2StopDetail["parcels"][number];
    }),
  );
  // Stop kinds without their own layout (such as `swap`) render as a
  // delivery, the resolver's own default kind.
  const stopType: MobileV2StopDetail["stopType"] =
    stopTypeRaw === "pickup" || stopTypeRaw === "rto" ? stopTypeRaw : "delivery";
  const cod =
    r.cod !== null && typeof r.cod === "object" && !Array.isArray(r.cod)
      ? (() => {
          const c = r.cod as Record<string, unknown>;
          return typeof c.amount === "number" && Number.isFinite(c.amount)
            ? Object.freeze({
                amount: c.amount,
                currency: asNonEmpty(c.currency),
              })
            : undefined;
        })()
      : undefined;
  const paymentCollection =
    r.paymentCollection !== null && typeof r.paymentCollection === "object" && !Array.isArray(r.paymentCollection)
      ? (() => {
          const p = r.paymentCollection as Record<string, unknown>;
          const expectedAmount =
            typeof p.expectedAmount === "number" && Number.isFinite(p.expectedAmount)
              ? p.expectedAmount
              : null;
          if (expectedAmount === null) return undefined;
          const collectedAmount =
            typeof p.collectedAmount === "number" && Number.isFinite(p.collectedAmount)
              ? p.collectedAmount
              : null;
          const tenderedAmount =
            typeof p.tenderedAmount === "number" && Number.isFinite(p.tenderedAmount)
              ? p.tenderedAmount
              : null;
          const changeDueAmount =
            typeof p.changeDueAmount === "number" && Number.isFinite(p.changeDueAmount)
              ? p.changeDueAmount
              : null;
          return Object.freeze({
            outcome: typeof p.outcome === "string" && p.outcome.length > 0 ? p.outcome : null,
            method: typeof p.method === "string" && p.method.length > 0 ? p.method : null,
            expectedAmount,
            collectedAmount,
            tenderedAmount,
            changeDueAmount,
            currency: asNonEmpty(p.currency),
            source: typeof p.source === "string" && p.source.length > 0
              ? p.source
              : "resolve_fieldops_stop_detail_v1",
            shipmentActionId:
              typeof p.shipmentActionId === "string" && p.shipmentActionId.length > 0
                ? p.shipmentActionId
                : null,
          } satisfies MobileV2StopPaymentCollection);
        })()
      : undefined;
  const closeout = parseMobileV2StopCloseout(r.closeout);
  const rawStopCount = num("stopCount");
  const stopCount =
    rawStopCount !== null && rawStopCount > 0 ? Math.floor(rawStopCount) : undefined;
  return Object.freeze({
    ...(closeout === undefined ? {} : { closeout }),
    ...(stopCount === undefined ? {} : { stopCount }),
    id,
    seq,
    customerInitials,
    customerName,
    customerPhone:
      typeof r.customerPhone === "string" && r.customerPhone.trim().length > 0
        ? r.customerPhone.trim()
        : undefined,
    trackingCode,
    stopType,
    stopKind: stopTypeRaw,
    hazards,
    etaMinutes,
    distanceKm,
    window,
    addressLines,
    addressNote:
      typeof r.addressNote === "string" && r.addressNote.length > 0
        ? r.addressNote
        : undefined,
    parcels,
    parcelsTotalLabel:
      typeof r.parcelsTotalLabel === "string" && r.parcelsTotalLabel.length > 0
        ? r.parcelsTotalLabel
        : undefined,
    proofChecklist,
    timeline,
    cod,
    paymentCollection,
  }) as MobileV2StopDetail;
}

export interface ResolveMobileV2StopDetailRenderOptions {
  readonly data: MobileV2StopDetail | undefined;
  /** Showcase stop; used only when `allowPreviewFallback` is true. */
  readonly fallback: MobileV2StopDetail;
  readonly stopId: string | null;
  readonly allowPreviewFallback: boolean;
}

/**
 * #600: live mode never shows the demo stop. Until the read settles the
 * stop is empty, keyed by the selected id; the stop and proof tabs show
 * the read's loading, error or no-stop state over it.
 */
export function resolveMobileV2StopDetailForRender(
  options: ResolveMobileV2StopDetailRenderOptions,
): MobileV2StopDetail {
  const { data, fallback, stopId, allowPreviewFallback } = options;
  if (data !== undefined) return data;
  if (allowPreviewFallback) return fallback;
  return Object.freeze({
    id: stopId ?? "",
    seq: 0,
    customerInitials: "",
    customerName: "",
    trackingCode: "",
    stopType: "delivery",
    hazards: Object.freeze([]),
    etaMinutes: 0,
    distanceKm: 0,
    window: "",
    addressLines: Object.freeze([]),
    parcels: Object.freeze([]),
    proofChecklist: Object.freeze([]),
    timeline: Object.freeze([]),
  }) as MobileV2StopDetail;
}

/**
 * #600: the stop-detail read. The demo stop is a showcase sample only.
 * Live mode reads only a persisted stop id (the RPC rejects any other id
 * with 22P02); with none selected the read stays idle and the screen
 * says so. Exported so tests run the real read without a query client.
 */
export function fieldopsStopDetailQuery(
  ctx: Pick<MobileV2RpcContext, "supabase" | "activeRole" | "policyContext">,
  stopId: string | null,
  fallback: MobileV2StopDetail,
) {
  return {
    queryKey: ["mobile-v2", "stop-detail", stopId, ctx.activeRole] as const,
    ...fieldopsSurfaceQuery(ctx.supabase, fallback, async (supabase) => {
      if (!isMobileV2PersistedUuid(stopId)) throw new Error(MOBILE_V2_NO_ACTIVE_STOP);
      return parseMobileV2StopDetailEnvelope(await callRpc({
        supabase,
        name: "resolve_fieldops_stop_detail_v1",
        params: {
          p_stop_id: stopId,
          p_active_role: ctx.activeRole,
          p_context: ctx.policyContext ?? {},
        },
      }));
    }),
    enabled: isPreviewMode(ctx.supabase) || isMobileV2PersistedUuid(stopId),
  };
}

export function useFieldopsStopDetailRpc(
  options: UseFieldopsStopDetailOptions,
): UseQueryResult<MobileV2StopDetail, Error> {
  const ctx = useMobileV2Rpc();
  return useQuery<MobileV2StopDetail, Error>({
    ...(options.query ?? {}),
    ...fieldopsStopDetailQuery(ctx, options.stopId, options.fallback),
  });
}

/** Error text when a live stop read runs with no persisted stop selected. */
export const MOBILE_V2_NO_ACTIVE_STOP = "mobile_v2_rpc:resolve_fieldops_stop_detail_v1 no active stop";

// ---------------------------------------------------------------------------
// Navigation — ui_navigation_v1('mobile') over ui_navigation.apps.mobile (SSOT)
//
// Engineering audit I1 (IMPORTANT): the drawer / bottom tabs / role list
// were driven off the `SAMPLE_NAV` fixture. AGENTS.md mandates
// `ui_navigation.apps.mobile` as the SSOT. This hook reads that SSOT via
// `ui_navigation_v1('mobile')`, the existing backend-gated reader that marks
// denied items with `disabled_reason`. The fixture is engaged only as the
// preview/offline fallback.
// ---------------------------------------------------------------------------

export interface UseFieldopsNavigationOptions {
  /** Fallback navigation sections used in preview mode or on empty/failed resolve. */
  readonly fallback: ReadonlyArray<MobileV2NavigationSection>;
  /** Pass-through useQuery overrides. */
  readonly query?: Omit<
    UseQueryOptions<ReadonlyArray<MobileV2NavigationSection>, Error>,
    "queryKey" | "queryFn"
  >;
}

export function useFieldopsNavigationRpc(
  options: UseFieldopsNavigationOptions,
): UseQueryResult<ReadonlyArray<MobileV2NavigationSection>, Error> {
  const ctx = useMobileV2Rpc();
  const { fallback } = options;
  return useQuery<ReadonlyArray<MobileV2NavigationSection>, Error>({
    ...(options.query ?? {}),
    queryKey: ["mobile-v2", "navigation", ctx.activeRole, ctx.policyContext ?? null],
    queryFn: async () => {
      if (isPreviewMode(ctx.supabase)) return fallback;
      const raw = await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name: "ui_navigation_v1",
        params: { p_app: "mobile" },
      });
      const sections = parseMobileV2NavigationPayload(raw);
      // The caller owns fallback policy: preview supplies SAMPLE_NAV, while
      // production supplies [] so malformed live navigation fails closed.
      return sections.length > 0 ? sections : fallback;
    },
  });
}

// ---------------------------------------------------------------------------
// Incident type registry — mobile_incident_policy.types[]
//
// Engineering audit B1 / I2: the incident sheet's type registry was a
// PREVIEW/DEV fixture only. This hook resolves the `mobile_incident_policy`
// settings category through the standard ladder so the production shell
// drives the incident sheet from DB policy; the fixture is the
// preview/offline fallback.
// ---------------------------------------------------------------------------

export interface UseFieldopsIncidentTypesOptions {
  /** Fallback incident-type registry used in preview mode or on empty/failed resolve. */
  readonly fallback: ReadonlyArray<MobileV2IncidentType>;
  /** Pass-through useQuery overrides. */
  readonly query?: Omit<
    UseQueryOptions<ReadonlyArray<MobileV2IncidentType>, Error>,
    "queryKey" | "queryFn"
  >;
}

export function useFieldopsIncidentTypesRpc(
  options: UseFieldopsIncidentTypesOptions,
): UseQueryResult<ReadonlyArray<MobileV2IncidentType>, Error> {
  const ctx = useMobileV2Rpc();
  const { fallback } = options;
  return useQuery<ReadonlyArray<MobileV2IncidentType>, Error>({
    ...(options.query ?? {}),
    queryKey: ["mobile-v2", "incident-types", ctx.activeRole, ctx.policyContext ?? null],
    ...fieldopsSurfaceQuery(ctx.supabase, fallback, async (supabase) =>
      mapFieldopsIncidentTypesPayload(
        await callFieldopsPolicyRpc({ supabase, policyContext: ctx.policyContext }, "mobile_incident_policy"),
      )),
  });
}

/**
 * #600: no policy row (or a row with no value) parses to an empty list,
 * which the incident sheet shows as an error with a retry: the database
 * contract always returns types. A value that is not a type list, or a
 * non-empty list with no valid type, is malformed. The fixture is never
 * substituted in live mode.
 */
export function mapFieldopsIncidentTypesPayload(raw: unknown): ReadonlyArray<MobileV2IncidentType> {
  const row = firstFieldopsPolicyRow(raw);
  if (row === null || row === undefined) return Object.freeze([]);
  const record = asRecord(row);
  if (record === null) throw mobileV2MalformedPayload("mobile_incident_policy");
  const value = record.value;
  if (value === null || value === undefined) return Object.freeze([]);
  const list = Array.isArray(value) ? value : asRecord(value)?.types;
  if (!Array.isArray(list)) throw mobileV2MalformedPayload("mobile_incident_policy");
  const types = parseMobileV2IncidentTypeList(list);
  if (list.length > 0 && types.length === 0) throw mobileV2MalformedPayload("mobile_incident_policy");
  return types;
}

// ---------------------------------------------------------------------------
// Onboarding/readiness readback - KYC, vehicle, cleaning, and pre-shift.
// Reconciles existing Mobile V2 write RPCs from backend state instead of
// trusting the write response alone.
// ---------------------------------------------------------------------------

const EMPTY_ONBOARDING_POLICY: MobileV2OnboardingPolicy = Object.freeze({
  photoCadenceHours: 24,
  cleaningCadenceHours: 24,
  healthAttestation: true,
  requiredDocuments: Object.freeze([]),
  vehiclePhotoAngles: Object.freeze([]),
  cleaningItems: Object.freeze([]),
  checklistItems: Object.freeze([]),
});

const EMPTY_ONBOARDING_REQUIREMENTS: MobileV2OnboardingRequirements = Object.freeze({
  docsUploadedCount: 0,
  requiredDocumentsCount: 0,
  requiredDocumentsSatisfiedCount: 0,
  docsComplete: false,
  vehicleSubmitted: false,
  vehiclePhotosSubmitted: false,
  requiredVehiclePhotoCount: 0,
  cleaningAttested: false,
  preShiftCleared: false,
  cleaningRequired: true,
});

const EMPTY_ONBOARDING_READBACK: MobileV2OnboardingReadbackEnvelope = Object.freeze({
  activeRole: "driver",
  organizationId: null,
  userId: null,
  shiftId: null,
  documents: Object.freeze([]),
  latestDoc: null,
  latestVehicle: null,
  latestVehiclePhotos: null,
  latestCleaning: null,
  latestPreShift: null,
  policy: EMPTY_ONBOARDING_POLICY,
  requirements: EMPTY_ONBOARDING_REQUIREMENTS,
});

function asStringArray(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) return Object.freeze([]);
  const out = value
    .map((item) => asNonEmpty(item))
    .filter((item): item is string => item !== null);
  return Object.freeze(out);
}

function parseOnboardingDoc(row: unknown): MobileV2OnboardingDocReadback | null {
  const r = asRecord(row);
  if (r === null) return null;
  const docId = asNonEmpty(r.doc_id ?? r.id);
  const docKey = asNonEmpty(r.doc_key);
  const decisionLogId = asNonEmpty(r.decision_log_id);
  const status = asNonEmpty(r.status);
  if (docId === null || docKey === null || decisionLogId === null || status === null) return null;
  return Object.freeze({
    docId,
    docKey,
    status,
    state: asNonEmpty(r.state) ?? status,
    decisionLogId,
    storagePath: asNonEmpty(r.storage_path),
    correlationId: asNonEmpty(r.correlation_id),
    submittedAt: asNonEmpty(r.submitted_at),
    ...optionalText("reviewReason", r.review_reason),
  });
}

function parseOnboardingVehicle(row: unknown): MobileV2OnboardingVehicleReadback | null {
  const r = asRecord(row);
  if (r === null) return null;
  const vehicleId = asNonEmpty(r.vehicle_id ?? r.id);
  const decisionLogId = asNonEmpty(r.decision_log_id);
  const plate = asNonEmpty(r.plate);
  const vin = asNonEmpty(r.vin);
  const year = asNonEmpty(r.year);
  const model = asNonEmpty(r.model);
  const status = asNonEmpty(r.status);
  if (
    vehicleId === null ||
    decisionLogId === null ||
    plate === null ||
    vin === null ||
    year === null ||
    model === null ||
    status === null
  ) {
    return null;
  }
  return Object.freeze({
    vehicleId,
    plate,
    vin,
    year,
    model,
    status,
    state: asNonEmpty(r.state) ?? status,
    decisionLogId,
    istimaraPath: asNonEmpty(r.istimara_path),
    correlationId: asNonEmpty(r.correlation_id),
    submittedAt: asNonEmpty(r.submitted_at),
    ...optionalText("reviewReason", r.review_reason),
  });
}

function parseOnboardingVehiclePhotos(
  row: unknown,
): MobileV2OnboardingVehiclePhotosReadback | null {
  const r = asRecord(row);
  if (r === null) return null;
  const photoSetId = asNonEmpty(r.photo_set_id ?? r.id);
  const decisionLogId = asNonEmpty(r.decision_log_id);
  const state = asNonEmpty(r.state);
  if (photoSetId === null || decisionLogId === null || state === null) return null;
  const rawPaths = asRecord(r.angle_paths);
  const anglePaths: Record<string, string> = {};
  if (rawPaths !== null) {
    for (const [angle, value] of Object.entries(rawPaths)) {
      const path = asNonEmpty(value);
      if (path !== null) anglePaths[angle] = path;
    }
  }
  return Object.freeze({
    photoSetId,
    anglePaths: Object.freeze(anglePaths),
    capturedAngleIds: asStringArray(r.captured_angle_ids),
    photoCount: Math.max(0, Math.round(asFiniteNumber(r.photo_count) ?? Object.keys(anglePaths).length)),
    state,
    decisionLogId,
    correlationId: asNonEmpty(r.correlation_id),
    submittedAt: asNonEmpty(r.submitted_at),
  });
}

function parseOnboardingCleaning(row: unknown): MobileV2OnboardingCleaningReadback | null {
  const r = asRecord(row);
  if (r === null) return null;
  const checkId = asNonEmpty(r.check_id ?? r.id);
  const decisionLogId = asNonEmpty(r.decision_log_id);
  const state = asNonEmpty(r.state);
  if (checkId === null || decisionLogId === null || state === null) return null;
  const checkedIds = asStringArray(r.checked_ids);
  return Object.freeze({
    checkId,
    checkedIds,
    itemCount: Math.max(0, Math.round(asFiniteNumber(r.item_count) ?? checkedIds.length)),
    photoPath: asNonEmpty(r.photo_path),
    state,
    decisionLogId,
    correlationId: asNonEmpty(r.correlation_id),
    submittedAt: asNonEmpty(r.submitted_at),
  });
}

function parseOnboardingPreShift(row: unknown): MobileV2OnboardingPreShiftReadback | null {
  const r = asRecord(row);
  if (r === null) return null;
  const passId = asNonEmpty(r.pass_id ?? r.id);
  const shiftId = asNonEmpty(r.shift_id);
  const decisionLogId = asNonEmpty(r.decision_log_id);
  const state = asNonEmpty(r.state);
  if (passId === null || shiftId === null || decisionLogId === null || state === null) return null;
  return Object.freeze({
    passId,
    shiftId,
    healthOk: r.health_ok === true,
    state,
    decisionLogId,
    correlationId: asNonEmpty(r.correlation_id),
    submittedAt: asNonEmpty(r.submitted_at),
  });
}

function parseOnboardingPolicyItems(raw: unknown): ReadonlyArray<MobileV2PolicyItem> {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const items: MobileV2PolicyItem[] = [];
  for (const item of raw) {
    const row = asRecord(item);
    const id = asNonEmpty(row?.id);
    const label = asNonEmpty(row?.label);
    if (row === null || id === null || label === null) continue;
    const labelAr = asNonEmpty(row.label_ar);
    const subAr = asNonEmpty(row.sub_ar);
    items.push(Object.freeze({
      id,
      label,
      sub: asNonEmpty(row.sub) ?? "",
      ...(labelAr !== null ? { labelAr } : {}),
      ...(subAr !== null ? { subAr } : {}),
    }));
  }
  return Object.freeze(items);
}

function parseOnboardingPolicy(raw: unknown): MobileV2OnboardingPolicy {
  const p = asRecord(raw) ?? {};
  return Object.freeze({
    photoCadenceHours: Math.max(1, Math.round(asFiniteNumber(p.photo_cadence_hours) ?? 24)),
    cleaningCadenceHours: Math.max(1, Math.round(asFiniteNumber(p.cleaning_cadence_hours) ?? 24)),
    healthAttestation: p.health_attestation !== false,
    requiredDocuments: asStringArray(p.required_documents),
    vehiclePhotoAngles: asStringArray(p.vehicle_photo_angles),
    cleaningItems: parseOnboardingPolicyItems(p.cleaning_items),
    checklistItems: parseOnboardingPolicyItems(p.checklist_items),
  });
}

export function mapFieldopsOnboardingReadbackEnvelope(
  raw: unknown,
): MobileV2OnboardingReadbackEnvelope {
  const r = asRecord(raw);
  if (r === null) return EMPTY_ONBOARDING_READBACK;
  const docs = Array.isArray(r.documents)
    ? Object.freeze(r.documents.map(parseOnboardingDoc).filter((d): d is MobileV2OnboardingDocReadback => d !== null))
    : Object.freeze([]);
  const requirements = asRecord(r.requirements);
  return Object.freeze({
    activeRole: asNonEmpty(r.active_role) ?? EMPTY_ONBOARDING_READBACK.activeRole,
    organizationId: asNonEmpty(r.organization_id),
    userId: asNonEmpty(r.user_id),
    shiftId: asNonEmpty(r.shift_id),
    documents: docs,
    latestDoc: parseOnboardingDoc(r.latest_doc),
    latestVehicle: parseOnboardingVehicle(r.latest_vehicle),
    latestVehiclePhotos: parseOnboardingVehiclePhotos(r.latest_vehicle_photos),
    latestCleaning: parseOnboardingCleaning(r.latest_cleaning),
    latestPreShift: parseOnboardingPreShift(r.latest_pre_shift),
    policy: parseOnboardingPolicy(r.policy),
    requirements: Object.freeze({
      docsUploadedCount: Math.max(0, Math.round(asFiniteNumber(requirements?.docs_uploaded_count) ?? docs.length)),
      requiredDocumentsCount: Math.max(0, Math.round(asFiniteNumber(requirements?.required_documents_count) ?? 0)),
      requiredDocumentsSatisfiedCount: Math.max(
        0,
        Math.round(asFiniteNumber(requirements?.required_documents_satisfied_count) ?? 0),
      ),
      docsComplete: requirements?.docs_complete === true,
      vehicleSubmitted: requirements?.vehicle_submitted === true,
      vehiclePhotosSubmitted: requirements?.vehicle_photos_submitted === true,
      requiredVehiclePhotoCount: Math.max(
        0,
        Math.round(asFiniteNumber(requirements?.required_vehicle_photo_count) ?? 0),
      ),
      cleaningAttested: requirements?.cleaning_attested === true,
      preShiftCleared: requirements?.pre_shift_cleared === true,
      cleaningRequired: requirements?.cleaning_required !== false,
    }),
  });
}

export function mobileV2CleaningMatchesWrite(
  latestCleaning: MobileV2OnboardingCleaningReadback | null | undefined,
  write: MobileV2WriteEnvelope,
  checkedIds: ReadonlyArray<string>,
): boolean {
  if (latestCleaning === null || latestCleaning === undefined) return false;
  return (
    latestCleaning.decisionLogId === write.decision_log_id &&
    latestCleaning.itemCount === checkedIds.length &&
    latestCleaning.checkedIds.every((id) => checkedIds.includes(id))
  );
}

export function mobileV2KycDocMatchesWrite(
  documents: ReadonlyArray<MobileV2OnboardingDocReadback>,
  write: MobileV2WriteEnvelope,
  docKey: string,
  storagePath: string,
): boolean {
  const normalizedStoragePath = storagePath.trim();
  if (normalizedStoragePath.length === 0) return false;
  const acceptedKeys =
    docKey === "idDoc"
      ? ["idDoc", "iqamaDoc", "national_id"]
      : docKey === "licenseDoc"
        ? ["licenseDoc", "driving_licence"]
        : [docKey];
  return documents.some((doc) =>
    acceptedKeys.includes(doc.docKey) &&
    doc.decisionLogId === write.decision_log_id &&
    doc.storagePath === normalizedStoragePath &&
    ["uploaded", "submitted", "approved", "verified", "cleared"].includes(doc.state),
  );
}

export function mobileV2KycVehicleMatchesWrite(
  latestVehicle: MobileV2OnboardingVehicleReadback | null | undefined,
  write: MobileV2WriteEnvelope,
  expected: {
    readonly plate: string;
    readonly vin: string;
    readonly year: string;
    readonly model: string;
    readonly istimaraPath: string | null | undefined;
  },
): boolean {
  if (latestVehicle === null || latestVehicle === undefined) return false;
  const expectedIstimaraPath = expected.istimaraPath?.trim() ?? "";
  if (expectedIstimaraPath.length === 0) return false;
  const writeState = typeof write.state === "string" ? write.state : null;
  return (
    latestVehicle.decisionLogId === write.decision_log_id &&
    latestVehicle.plate === expected.plate &&
    latestVehicle.vin === expected.vin &&
    latestVehicle.year === expected.year &&
    latestVehicle.model === expected.model &&
    latestVehicle.istimaraPath === expectedIstimaraPath &&
    ["submitted", "uploaded", "approved", "verified", "cleared"].includes(latestVehicle.state) &&
    (writeState === null || ["submitted", "uploaded", "approved", "verified", "cleared"].includes(writeState))
  );
}

export function mobileV2VehiclePhotosMatchWrite(
  latestPhotos: MobileV2OnboardingVehiclePhotosReadback | null | undefined,
  write: MobileV2WriteEnvelope,
  requiredAngles: ReadonlyArray<string>,
  expectedAnglePaths?: Readonly<Record<string, string>>,
): boolean {
  if (latestPhotos === null || latestPhotos === undefined) return false;
  const writeState = typeof write.state === "string" ? write.state : null;
  const required = requiredAngles.filter((angle) => angle.trim().length > 0);
  return (
    required.length > 0 &&
    latestPhotos.decisionLogId === write.decision_log_id &&
    ["submitted", "uploaded", "approved", "verified", "cleared"].includes(latestPhotos.state) &&
    (writeState === null || ["submitted", "uploaded", "approved", "verified", "cleared"].includes(writeState)) &&
    required.every((angle) => {
      const path = latestPhotos.anglePaths[angle];
      if (typeof path !== "string" || path.trim().length === 0) return false;
      const expectedPath = expectedAnglePaths?.[angle]?.trim();
      if (expectedAnglePaths !== undefined) {
        return expectedPath !== undefined && expectedPath.length > 0 && path.trim() === expectedPath;
      }
      return true;
    })
  );
}

export function mobileV2PreShiftMatchesWrite(
  latestPreShift: MobileV2OnboardingPreShiftReadback | null | undefined,
  write: MobileV2WriteEnvelope,
  shiftId: string,
  healthOk: boolean,
  checkedItemIds: ReadonlyArray<string> = [],
): boolean {
  if (latestPreShift === null || latestPreShift === undefined) return false;
  const writeState = typeof write.state === "string" ? write.state : null;
  const recorded = asStringArray(write.checked_item_ids);
  if (recorded.length !== checkedItemIds.length || !checkedItemIds.every((id) => recorded.includes(id))) {
    return false;
  }
  return (
    healthOk === true &&
    latestPreShift.healthOk === true &&
    latestPreShift.state === "cleared" &&
    latestPreShift.decisionLogId === write.decision_log_id &&
    latestPreShift.shiftId === shiftId &&
    (writeState === null || writeState === "cleared")
  );
}

export function mobileV2PreShiftReadbackConfirmsHealthOk(
  latestPreShift: MobileV2OnboardingPreShiftReadback | null | undefined,
  shiftId: string | null | undefined,
): boolean {
  if (latestPreShift === null || latestPreShift === undefined) return false;
  if (typeof shiftId !== "string" || shiftId.trim().length === 0) return false;
  return (
    latestPreShift.shiftId === shiftId &&
    latestPreShift.healthOk === true &&
    latestPreShift.state === "cleared"
  );
}

export interface UseFieldopsOnboardingReadbackOptions {
  readonly enabled?: boolean;
  readonly shiftId?: string | null;
}

export function useFieldopsOnboardingReadbackRpc(
  options: UseFieldopsOnboardingReadbackOptions = {},
): UseQueryResult<MobileV2OnboardingReadbackEnvelope, Error> {
  const ctx = useMobileV2Rpc();
  const enabled = options.enabled ?? true;
  const shiftId = options.shiftId ?? null;
  return useQuery<MobileV2OnboardingReadbackEnvelope, Error>({
    queryKey: ["mobile-v2", "onboarding-readback", ctx.activeRole, shiftId, ctx.policyContext ?? null],
    queryFn: async () => {
      if (isPreviewMode(ctx.supabase)) return EMPTY_ONBOARDING_READBACK;
      const raw = await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name: "resolve_fieldops_onboarding_readback_v1",
        params: {
          p_active_role: ctx.activeRole,
          p_context: {
            ...(ctx.policyContext ?? {}),
            ...(shiftId ? { shift_id: shiftId } : {}),
          },
        },
      });
      return mapFieldopsOnboardingReadbackEnvelope(raw);
    },
    enabled,
  });
}

// ---------------------------------------------------------------------------
// Incident readback - latest incident filed by the active Mobile V2 caller.
// The sheet reconciles from this backend resolver after submit instead of
// treating the write response alone as visible proof.
// ---------------------------------------------------------------------------

export interface UseFieldopsLatestIncidentOptions {
  readonly enabled?: boolean;
}

export function parseMobileV2IncidentReadback(raw: unknown): MobileV2IncidentReadback | null {
  const envelope = asRecord(raw);
  const row = asRecord(envelope?.latest_incident ?? raw);
  if (row === null) return null;
  const incidentId = asNonEmpty(row.incident_id ?? row.id);
  const decisionLogId = asNonEmpty(row.decision_log_id);
  const typeId = asNonEmpty(row.type_id);
  const severity = asNonEmpty(row.severity);
  if (incidentId === null || decisionLogId === null || typeId === null || severity === null) {
    return null;
  }
  return Object.freeze({
    incidentId,
    decisionLogId,
    typeId,
    severity,
    statement: asNonEmpty(row.statement),
    stopId: asNonEmpty(row.stop_id),
    photoPath: asNonEmpty(row.photo_storage_path ?? row.photo_path),
    submittedAt: asNonEmpty(row.submitted_at ?? row.created_at),
  });
}

export function mapFieldopsLatestIncidentEnvelope(raw: unknown): MobileV2IncidentReadback | null {
  return parseMobileV2IncidentReadback(raw);
}

export function mobileV2IncidentMatchesWrite(
  latestIncident: MobileV2IncidentReadback | null | undefined,
  write: MobileV2WriteEnvelope,
  typeId: string,
  severity: string,
  statement: string,
  photoPath?: string | null,
): boolean {
  if (latestIncident === null || latestIncident === undefined) return false;
  const incidentId = typeof write.incident_id === "string" ? write.incident_id : null;
  const expectedStatement = statement.trim();
  const latestStatement = latestIncident.statement?.trim() ?? "";
  const expectedPhotoPath = photoPath === undefined ? undefined : (photoPath?.trim() || null);
  const latestPhotoPath = latestIncident.photoPath?.trim() || null;
  return (
    latestIncident.decisionLogId === write.decision_log_id &&
    (incidentId === null || latestIncident.incidentId === incidentId) &&
    latestIncident.typeId === typeId &&
    latestIncident.severity === severity &&
    latestStatement === expectedStatement &&
    (expectedPhotoPath === undefined || latestPhotoPath === expectedPhotoPath)
  );
}

export function useFieldopsLatestIncidentRpc(
  options: UseFieldopsLatestIncidentOptions = {},
): UseQueryResult<MobileV2IncidentReadback | null, Error> {
  const ctx = useMobileV2Rpc();
  const previewMode = isPreviewMode(ctx.supabase);
  const enabled = !previewMode && (options.enabled ?? true);
  return useQuery<MobileV2IncidentReadback | null, Error>({
    queryKey: ["mobile-v2", "latest-incident", ctx.activeRole, ctx.policyContext ?? null],
    queryFn: async () => {
      if (isPreviewMode(ctx.supabase)) return null;
      const raw = await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name: "resolve_fieldops_latest_incident_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      });
      return mapFieldopsLatestIncidentEnvelope(raw);
    },
    enabled,
    staleTime: previewMode ? Infinity : 0,
  });
}

// ---------------------------------------------------------------------------
// Damage-hold readback - latest damaged parcel hold submitted by the active
// Mobile V2 caller. The damage-hold sheet uses this after submit so visible
// state reconciles from shipment_holds, not the write envelope alone.
// ---------------------------------------------------------------------------

export interface MobileV2DamageHoldReadback {
  readonly holdId: string;
  readonly decisionLogId: string;
  readonly parcelId: string;
  readonly severityId: string;
  readonly note: string | null;
  readonly photoPath: string | null;
  readonly state: string;
  readonly submittedAt: string | null;
}

export interface UseFieldopsLatestDamageHoldOptions {
  readonly enabled?: boolean;
}

export function parseMobileV2DamageHoldReadback(raw: unknown): MobileV2DamageHoldReadback | null {
  const envelope = asRecord(raw);
  const row = asRecord(envelope?.latest_damage_hold ?? raw);
  if (row === null) return null;
  const holdId = asNonEmpty(row.hold_id ?? row.id);
  const decisionLogId = asNonEmpty(row.decision_log_id);
  const parcelId = asNonEmpty(row.parcel_id);
  const severityId = asNonEmpty(row.severity_id);
  const state = asNonEmpty(row.state ?? row.status);
  if (
    holdId === null ||
    decisionLogId === null ||
    parcelId === null ||
    severityId === null ||
    state === null
  ) {
    return null;
  }
  return Object.freeze({
    holdId,
    decisionLogId,
    parcelId,
    severityId,
    note: asNonEmpty(row.note),
    photoPath: asNonEmpty(row.photo_storage_path ?? row.photo_path),
    state,
    submittedAt: asNonEmpty(row.submitted_at ?? row.created_at),
  });
}

export function mapFieldopsLatestDamageHoldEnvelope(raw: unknown): MobileV2DamageHoldReadback | null {
  return parseMobileV2DamageHoldReadback(raw);
}

export function mobileV2DamageHoldMatchesWrite(
  latestHold: MobileV2DamageHoldReadback | null | undefined,
  write: MobileV2WriteEnvelope,
  parcelId: string,
  severityId: string,
  note: string,
  photoPath: string,
): boolean {
  if (latestHold === null || latestHold === undefined) return false;
  const holdId = typeof write.hold_id === "string" ? write.hold_id : null;
  return (
    latestHold.decisionLogId === write.decision_log_id &&
    (holdId === null || latestHold.holdId === holdId) &&
    latestHold.parcelId === parcelId &&
    latestHold.severityId === severityId &&
    (latestHold.note?.trim() ?? "") === note.trim() &&
    latestHold.photoPath === photoPath &&
    latestHold.state === "open"
  );
}

export function useFieldopsLatestDamageHoldRpc(
  options: UseFieldopsLatestDamageHoldOptions = {},
): UseQueryResult<MobileV2DamageHoldReadback | null, Error> {
  const ctx = useMobileV2Rpc();
  const enabled = options.enabled ?? true;
  return useQuery<MobileV2DamageHoldReadback | null, Error>({
    queryKey: ["mobile-v2", "latest-damage-hold", ctx.activeRole, ctx.policyContext ?? null],
    queryFn: async () => {
      if (isPreviewMode(ctx.supabase)) return null;
      const raw = await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name: "resolve_fieldops_latest_damage_hold_v1",
        params: { p_active_role: ctx.activeRole, p_context: ctx.policyContext ?? {} },
      });
      return mapFieldopsLatestDamageHoldEnvelope(raw);
    },
    enabled,
  });
}

// ===========================================================================
// Write-side mutations — companion bindings against the
// fieldops_mobile_v2_write_rpcs_pack_v1 migration shipped 2026-05-12.
//
// Each hook:
//   - generates a fresh p_idempotency_key (crypto.randomUUID()) per call so
//     replay-safe writes are the default, never an opt-in
//   - returns a synthetic { ok: true, decision_log_id: "preview-<uuid>" }
//     envelope in preview mode (supabase === null) so the preview UI keeps
//     flowing even without a connected backend
//   - surfaces RPC errors via the useMutation result's `error`/`onError`
//     contract — callers must handle failure explicitly; the hook never
//     swallows backend errors
//
// RPC contracts mirror the migration verbatim. Do NOT rename params here —
// PostgREST resolves by exact param spelling.
// ---------------------------------------------------------------------------

/** Synthetic success envelope returned by every write mutation. Decision
 *  ids in preview mode are prefixed `preview-` so callers can recognize
 *  non-canonical ids in telemetry / outbox UIs. In production they are the
 *  real `decision_log.id` returned by the SECURITY DEFINER function. */
export interface MobileV2WriteEnvelope {
  readonly ok: true;
  readonly decision_log_id: string;
  readonly state?: string;
  readonly [extra: string]: unknown;
}

/** Exported for unit testing. Use crypto.randomUUID when available, fallback
 *  to a v4 byte-shuffle. */
export function newIdempotencyKey(): string {
  // crypto.randomUUID() ships in modern RN (Hermes >= 0.74) and all
  // evergreen web. The preview screen runs on Expo Web where it is
  // available by default; production RN paths share the polyfill via
  // `react-native-get-random-values` already loaded at app boot.
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Defensive fallback so the hook never throws if a host lacks
  // crypto.randomUUID — produces a v4-shaped id that still satisfies the
  // RPC's UUID parameter type when used in non-preview environments where
  // crypto is unexpectedly missing (e.g. older Jest jsdom).
  let bytes: Uint8Array;
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    bytes = crypto.getRandomValues(new Uint8Array(16));
  } else {
    bytes = new Uint8Array(16);
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  // RFC 4122 v4 byte layout
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * True when `value` is a canonical RFC-4122 UUID — i.e. a real persisted
 * primary key returned by a backend RPC, not a fixture / showcase identifier
 * (`STP-003`, `TRIP-9913`, `preview-photo-…`). FieldOps V2 write RPCs that
 * take a UUID parameter (`p_stop_id`, `p_photo_id`, …) reject a non-UUID
 * argument with Postgres SQLSTATE `22P02`; callers use this guard to keep
 * fixture-backed showcase rows out of live RPC calls.
 */
export function isMobileV2PersistedUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

/** Exported for unit testing. Build a synthetic write envelope used by every
 *  mutation hook when supabase is null (preview / offline). */
export function previewEnvelope(state: string, extra?: Record<string, unknown>): MobileV2WriteEnvelope {
  // Spread `extra` first so the typed contract fields are not clobbered
  // by overlapping keys the caller passes in.
  return Object.freeze({
    ...(extra ?? {}),
    ok: true as const,
    decision_log_id: `preview-${newIdempotencyKey()}`,
    state,
  }) as MobileV2WriteEnvelope;
}

/** Exported for unit testing. Validates the server's write response shape
 *  and throws when decision_log_id is missing — never fabricates a success id. */
export function parseWriteEnvelope(raw: unknown, fallbackState: string): MobileV2WriteEnvelope {
  if (raw !== null && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    const decisionId = typeof r.decision_log_id === "string" ? r.decision_log_id : null;
    if (decisionId !== null) {
      // Spread server fields first, then pin the typed `ok`/`decision_log_id`
      // shape and the resolved `state` last so they are not clobbered by
      // an unexpectedly-shaped server response.
      return Object.freeze({
        ...r,
        ok: true as const,
        decision_log_id: decisionId,
        state: typeof r.state === "string" ? r.state : fallbackState,
      }) as MobileV2WriteEnvelope;
    }
  }
  // Server returned an unexpected shape — surface that explicitly rather
  // than fabricating a success id.
  throw new Error(`mobile_v2_rpc: unexpected write envelope ${JSON.stringify(raw)}`);
}

type WriteMutationOptions<TInput> = Omit<
  UseMutationOptions<MobileV2WriteEnvelope, Error, TInput>,
  "mutationFn"
>;

// ---------------------------------------------------------------------------
// 1) submit_fieldops_proof_v1
// ---------------------------------------------------------------------------

export interface SubmitFieldopsProofInput {
  readonly p_stop_id: string;
  /** delivered | failed | partial */
  readonly p_outcome: "delivered" | "failed" | "partial";
  readonly p_evidence: Record<string, unknown>;
}

export function useFieldopsSubmitProofMutation(
  options?: WriteMutationOptions<SubmitFieldopsProofInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsProofInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsProofInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope(
          input.p_outcome === "delivered" ? "done" : input.p_outcome,
          { stop_id: input.p_stop_id },
        );
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_proof_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, input.p_outcome);
    },
  });
}

// ---------------------------------------------------------------------------
// 2) advance_fieldops_trip_stage_v1
// ---------------------------------------------------------------------------

export interface AdvanceFieldopsTripStageInput {
  readonly p_trip_id: string;
  /** Canonical 8-step stage vocabulary (see mobile-v2-trips-screen.tsx). */
  readonly p_next_stage:
    | "assigned"
    | "gate-in"
    | "loading"
    | "sealed"
    | "in-transit"
    | "arrived"
    | "gate-out"
    | "reconciled";
  readonly p_seal_no: string | null;
}

export function useFieldopsAdvanceTripStageMutation(
  options?: WriteMutationOptions<AdvanceFieldopsTripStageInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, AdvanceFieldopsTripStageInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, AdvanceFieldopsTripStageInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope(input.p_next_stage, { trip_id: input.p_trip_id });
      }
      const raw = await callRpcOrEnqueue(ctx, "advance_fieldops_trip_stage_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, input.p_next_stage);
    },
  });
}

// ---------------------------------------------------------------------------
// 3) induct_fieldops_parcel_v1
// ---------------------------------------------------------------------------

export interface InductFieldopsParcelInput {
  readonly p_bay: string;
  readonly p_tracking_number: string;
}

export function useFieldopsInductParcelMutation(
  options?: WriteMutationOptions<InductFieldopsParcelInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, InductFieldopsParcelInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, InductFieldopsParcelInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("inducted", {
          bay: input.p_bay,
          tracking_number: input.p_tracking_number,
        });
      }
      const raw = await callRpcOrEnqueue(ctx, "induct_fieldops_parcel_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "inducted");
    },
  });
}

// ---------------------------------------------------------------------------
// 4) sign_fieldops_cash_drop_v2
// ---------------------------------------------------------------------------

export interface SignFieldopsCashDropInput {
  readonly p_expected_amount: number;
  readonly p_actual_amount: number;
  readonly p_currency: string;
  readonly p_route_run_id: string | null;
  readonly p_supervisor_name: string | null;
  readonly p_photo_id: string | null;
}

export async function signFieldopsCashDrop(
  ctx: MobileV2RpcContext,
  input: SignFieldopsCashDropInput,
): Promise<MobileV2WriteEnvelope> {
  const currency = input.p_currency.trim().toUpperCase();
  const variance = input.p_actual_amount - input.p_expected_amount;
  const state = variance === 0 ? "balanced" : "variance";
  if (isPreviewMode(ctx.supabase)) {
    return previewEnvelope(state, { currency, variance_amount: variance });
  }
  const raw = await callRpcOrEnqueue(ctx, "sign_fieldops_cash_drop_v2", {
    ...input,
    p_currency: currency,
    p_idempotency_key: newIdempotencyKey(),
  });
  const write = parseWriteEnvelope(raw, state);
  if (write.currency !== currency) {
    throw mobileV2MalformedPayload("sign_fieldops_cash_drop_v2");
  }
  return write;
}

export function useFieldopsSignCashDropMutation(
  options?: WriteMutationOptions<SignFieldopsCashDropInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SignFieldopsCashDropInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SignFieldopsCashDropInput>({
    ...(options ?? {}),
    mutationFn: (input) => signFieldopsCashDrop(ctx, input),
  });
}

// ---------------------------------------------------------------------------
// 5) request_fieldops_wallet_withdraw_v1
// ---------------------------------------------------------------------------

export interface RequestFieldopsWalletWithdrawInput {
  readonly p_amount_sar: number;
}

export function useFieldopsRequestWalletWithdrawMutation(
  options?: WriteMutationOptions<RequestFieldopsWalletWithdrawInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, RequestFieldopsWalletWithdrawInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, RequestFieldopsWalletWithdrawInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("requested", { amount_sar: input.p_amount_sar });
      }
      const raw = await callRpcOrEnqueue(ctx, "request_fieldops_wallet_withdraw_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "requested");
    },
  });
}

// ---------------------------------------------------------------------------
// 6) submit_fieldops_hold_decision_v1
// ---------------------------------------------------------------------------

export interface SubmitFieldopsHoldDecisionInput {
  readonly p_hold_id: string;
  /** Canonical hold action vocabulary mirroring the migration CHECK. */
  readonly p_action: "reinduct" | "escalate" | "discard";
  readonly p_note: string | null;
}

export function useFieldopsSubmitHoldDecisionMutation(
  options?: WriteMutationOptions<SubmitFieldopsHoldDecisionInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsHoldDecisionInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsHoldDecisionInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope(input.p_action, { hold_id: input.p_hold_id });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_hold_decision_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, input.p_action);
    },
  });
}

// ---------------------------------------------------------------------------
// 7) release_fieldops_hub_pickup_v1
// ---------------------------------------------------------------------------

export interface ReleaseFieldopsHubPickupInput {
  readonly p_queue_id: string;
  /** Six-digit recipient code. This request is online-only. */
  readonly p_otp: string;
}

export function parseHubPickupRelease(raw: unknown): MobileV2WriteEnvelope {
  const result = raw as { ok?: unknown; code?: unknown } | null;
  if (result?.ok === false && result.code === "pickup_verification_denied") {
    throw Object.assign(new Error("Pickup verification denied"), { code: result.code });
  }
  return parseWriteEnvelope(raw, "released");
}

export function useFieldopsRetryHubPickupCodeMutation(): UseMutationResult<boolean, Error, MobileV2HubPickupQueueItem> {
  const ctx = useMobileV2Rpc();
  return useMutation({
    networkMode: "always",
    retry: false,
    gcTime: 0,
    mutationFn: async ({ id, codeReissueDispatchId, codeRecoveryChallengeId }) => {
      const [name, params] = codeRecoveryChallengeId
        ? ["recover_fieldops_hub_pickup_code_v1", { p_queue_id: id, p_challenge_id: codeRecoveryChallengeId }] as const
        : codeReissueDispatchId
          ? ["reissue_fieldops_hub_pickup_code_v1", { p_queue_id: id, p_dispatch_id: codeReissueDispatchId }] as const
          : ["retry_fieldops_hub_pickup_code_v1", { p_queue_id: id }] as const;
      const result = await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name,
        params,
        attestRpc: ctx.attestRpc,
      });
      if (typeof result !== "boolean") throw mobileV2MalformedPayload(name);
      return result;
    },
  });
}

export function useFieldopsReleaseHubPickupMutation(
  options?: WriteMutationOptions<ReleaseFieldopsHubPickupInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, ReleaseFieldopsHubPickupInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, ReleaseFieldopsHubPickupInput>({
    ...(options ?? {}),
    networkMode: "always",
    retry: false,
    gcTime: 0,
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("released", { queue_id: input.p_queue_id });
      }
      const raw = await callRpcOrEnqueue(ctx, HUB_PICKUP_RELEASE_RPC, {
        ...input,
        p_idempotency_key: key,
      });
      return parseHubPickupRelease(raw);
    },
  });
}

// ---------------------------------------------------------------------------
// 8) mark_fieldops_return_received_v1
// ---------------------------------------------------------------------------

export interface MarkFieldopsReturnReceivedInput {
  readonly p_stop_id: string;
}

export function useFieldopsMarkReturnReceivedMutation(
  options?: WriteMutationOptions<MarkFieldopsReturnReceivedInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, MarkFieldopsReturnReceivedInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, MarkFieldopsReturnReceivedInput>({
    ...(options ?? {}),
    // The write itself owns the offline-first boundary. React Query's
    // default `online` mode pauses a mutation when the browser reports an
    // offline transition, which bypasses callRpcOrEnqueue and leaves the
    // return action without a durable outbox entry or an error callback.
    // Always run the mutation so callRpcOrEnqueue can persist retryable
    // transport failures before surfacing them to the stop screen.
    networkMode: "always",
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("rto", { stop_id: input.p_stop_id });
      }
      const raw = await callRpcOrEnqueue(ctx, "mark_fieldops_return_received_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "rto");
    },
  });
}

// ---------------------------------------------------------------------------
// 9) record_location_ping_v1 — route-map location readback.
// ---------------------------------------------------------------------------

export interface RecordFieldopsLocationPingInput {
  readonly p_ping: {
    readonly device_id: string | null;
    readonly route_run_id?: string | null;
    readonly route_stop_id?: string | null;
    readonly lat: number;
    readonly lng: number;
    readonly accuracy_m?: number | null;
    readonly speed_mps?: number | null;
    readonly heading_deg?: number | null;
    readonly captured_at: string;
    readonly metadata?: Record<string, unknown>;
  };
}

export interface MobileV2LocationPingReadback {
  readonly locationPingId: string;
  readonly created: boolean;
  readonly idempotencyKey: string;
  readonly deviceId: string | null;
  readonly routeRunId: string | null;
  readonly routeStopId: string | null;
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly capturedAt: string;
}

type LocationPingMutationOptions = Omit<
  UseMutationOptions<MobileV2LocationPingReadback, Error, RecordFieldopsLocationPingInput>,
  "mutationFn"
>;

function readLocationPingRow(raw: unknown): Record<string, unknown> | null {
  if (Array.isArray(raw)) {
    const first = raw[0];
    return first !== null && typeof first === "object" && !Array.isArray(first)
      ? (first as Record<string, unknown>)
      : null;
  }
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;
}

function readNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseMobileV2LocationPingReadback(
  raw: unknown,
  input: RecordFieldopsLocationPingInput["p_ping"],
  idempotencyKey: string,
): MobileV2LocationPingReadback {
  const row = readLocationPingRow(raw);
  const locationPingId =
    typeof row?.location_ping_id === "string" && row.location_ping_id.trim() !== ""
      ? row.location_ping_id
      : null;
  if (locationPingId === null) {
    throw new Error(`mobile_v2_rpc: unexpected location ping readback ${JSON.stringify(raw)}`);
  }
  return Object.freeze({
    locationPingId,
    created: row?.created === true,
    idempotencyKey,
    deviceId: input.device_id ?? null,
    routeRunId: input.route_run_id ?? null,
    routeStopId: input.route_stop_id ?? null,
    latitude: input.lat,
    longitude: input.lng,
    accuracyM: readNullableNumber(input.accuracy_m),
    capturedAt: input.captured_at,
  });
}

export function useFieldopsRecordLocationPingMutation(
  options?: LocationPingMutationOptions,
): UseMutationResult<MobileV2LocationPingReadback, Error, RecordFieldopsLocationPingInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2LocationPingReadback, Error, RecordFieldopsLocationPingInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      const ping = {
        ...input.p_ping,
        idempotency_key: key,
        metadata: {
          ...(input.p_ping.metadata ?? {}),
          app: "fieldops",
          source: "fieldops_mobile_v2_route_map",
        },
      };
      if (isPreviewMode(ctx.supabase)) {
        return parseMobileV2LocationPingReadback(
          [{ location_ping_id: `preview-${key}`, created: true }],
          ping,
          key,
        );
      }
      const raw = await callRpcOrEnqueue(ctx, "record_location_ping_v1", { p_ping: ping });
      return parseMobileV2LocationPingReadback(raw, ping, key);
    },
  });
}

// ---------------------------------------------------------------------------
// Pack-v2 write mutations (auth + KYC + ops sheets)
// Engineering audit P0: every sheet's onConfirm goes nowhere without these
// FE bindings. Each follows the same pattern as 1-8:
//   - generates p_idempotency_key per call
//   - preview-mode envelope keeps the audit gallery interactive
//   - throws on RPC error; callers handle via react-query.isError
// ---------------------------------------------------------------------------

// 9) submit_fieldops_auth_otp_v1 — submit 6-digit OTP. The RPC verifies the
// OTP server-side via the policy-driven `verify_fieldops_otp_v1` (migration
// 202605131200_fieldops_auth_otp_verifier_v1), which fail-closes by default
// and dispatches per `mobile_auth_policy` provider (test / edge_fn). A failed
// OTP raises a SECURITY exception so the FE surfaces the retry path instead
// of a fabricated success.
export interface SubmitFieldopsAuthOtpInput {
  readonly p_employee_id: string;
  readonly p_otp: string;
}

export function useFieldopsSubmitAuthOtpMutation(
  options?: WriteMutationOptions<SubmitFieldopsAuthOtpInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsAuthOtpInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsAuthOtpInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("authenticated", { employee_id: input.p_employee_id });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_auth_otp_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "authenticated");
    },
  });
}

// 10) submit_fieldops_role_set_v1 — pick active role after multi-role sign-up.
export interface SubmitFieldopsRoleSetInput {
  readonly p_role_id: string;
}

export function useFieldopsSubmitRoleSetMutation(
  options?: WriteMutationOptions<SubmitFieldopsRoleSetInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsRoleSetInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsRoleSetInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("role-set", { role_id: input.p_role_id });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_role_set_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "role-set");
    },
  });
}

// 11) submit_fieldops_kyc_doc_v1 — upload one ID/license/iqama doc.
export interface SubmitFieldopsKycDocInput {
  readonly p_doc_key: string;
  readonly p_storage_path: string;
}

export function useFieldopsSubmitKycDocMutation(
  options?: WriteMutationOptions<SubmitFieldopsKycDocInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsKycDocInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsKycDocInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("kyc-doc-saved", { doc_key: input.p_doc_key });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_kyc_doc_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "kyc-doc-saved");
    },
  });
}

// 12) submit_fieldops_kyc_vehicle_v1 — vehicle registration + istimara photo.
export interface SubmitFieldopsKycVehicleInput {
  readonly p_plate: string;
  readonly p_vin: string;
  readonly p_year: string;
  readonly p_model: string;
  readonly p_istimara_path: string;
}

export function useFieldopsSubmitKycVehicleMutation(
  options?: WriteMutationOptions<SubmitFieldopsKycVehicleInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsKycVehicleInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsKycVehicleInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("kyc-vehicle-saved", { plate: input.p_plate });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_kyc_vehicle_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "kyc-vehicle-saved");
    },
  });
}

// 13) record_fieldops_cleaning_check_v1 — daily cabin+cargo cleaning attestation.
// 12b) submit_fieldops_vehicle_photos_v1 - vehicle angle photo evidence.
export interface SubmitFieldopsVehiclePhotosInput {
  readonly p_angle_paths: Readonly<Record<string, string>>;
}

export function useFieldopsSubmitVehiclePhotosMutation(
  options?: WriteMutationOptions<SubmitFieldopsVehiclePhotosInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsVehiclePhotosInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsVehiclePhotosInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("vehicle-photos-saved", {
          photo_count: Object.keys(input.p_angle_paths).length,
        });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_vehicle_photos_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "vehicle-photos-saved");
    },
  });
}

// 13) record_fieldops_cleaning_check_v1 - daily cabin+cargo cleaning attestation.
export interface RecordFieldopsCleaningCheckInput {
  readonly p_checked_ids: ReadonlyArray<string>;
  readonly p_photo_path: string;
}

export function useFieldopsRecordCleaningCheckMutation(
  options?: WriteMutationOptions<RecordFieldopsCleaningCheckInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, RecordFieldopsCleaningCheckInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, RecordFieldopsCleaningCheckInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("cleaning-recorded", { checks: input.p_checked_ids.length });
      }
      const raw = await callRpcOrEnqueue(ctx, "record_fieldops_cleaning_check_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "cleaning-recorded");
    },
  });
}

// 14) pass_fieldops_pre_shift_gate_v2 — confirm shift readiness gate with the ticked checks.
export interface PassFieldopsPreShiftGateInput {
  readonly p_shift_id: string;
  /** Null when the policy does not ask for the fit-to-drive attestation. */
  readonly p_health_ok: boolean | null;
  readonly p_checked_item_ids: ReadonlyArray<string>;
}

export function useFieldopsPassPreShiftGateMutation(
  options?: WriteMutationOptions<PassFieldopsPreShiftGateInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, PassFieldopsPreShiftGateInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, PassFieldopsPreShiftGateInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope(input.p_health_ok === false ? "blocked" : "cleared", {
          shift_id: input.p_shift_id,
          checked_item_ids: input.p_checked_item_ids,
        });
      }
      const raw = await callRpcOrEnqueue(ctx, "pass_fieldops_pre_shift_gate_v2", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, input.p_health_ok === false ? "blocked" : "cleared");
    },
  });
}

// 15) submit_fieldops_incident_v1 — driver incident report with optional photo.
export interface SubmitFieldopsIncidentInput {
  readonly p_type_id: string;
  readonly p_stop_id: string | null;
  readonly p_severity: string;
  readonly p_statement: string;
  readonly p_photo_path: string | null;
}

export function useFieldopsSubmitIncidentMutation(
  options?: WriteMutationOptions<SubmitFieldopsIncidentInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsIncidentInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsIncidentInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("incident-filed", { type_id: input.p_type_id });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_incident_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "incident-filed");
    },
  });
}

// 17) submit_fieldops_reschedule_v1 — propose a new delivery window.
export interface SubmitFieldopsRescheduleInput {
  readonly p_stop_id: string;
  readonly p_window_start: string;
  readonly p_window_end: string;
  readonly p_note: string | null;
}

export function useFieldopsSubmitRescheduleMutation(
  options?: WriteMutationOptions<SubmitFieldopsRescheduleInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsRescheduleInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsRescheduleInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("rescheduled", { stop_id: input.p_stop_id });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_reschedule_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "rescheduled");
    },
  });
}

// 18) submit_fieldops_damage_hold_v1 — flag a damaged parcel + photo.
export interface SubmitFieldopsDamageHoldInput {
  readonly p_parcel_id: string;
  readonly p_severity_id: string;
  readonly p_note: string | null;
  readonly p_photo_path: string;
}

export function useFieldopsSubmitDamageHoldMutation(
  options?: WriteMutationOptions<SubmitFieldopsDamageHoldInput>,
): UseMutationResult<MobileV2WriteEnvelope, Error, SubmitFieldopsDamageHoldInput> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, SubmitFieldopsDamageHoldInput>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const key = newIdempotencyKey();
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope("damage-held", { parcel_id: input.p_parcel_id });
      }
      const raw = await callRpcOrEnqueue(ctx, "submit_fieldops_damage_hold_v1", {
        ...input,
        p_idempotency_key: key,
      });
      return parseWriteEnvelope(raw, "damage-held");
    },
  });
}

// 19) End-of-day reconciliation.
export function fieldopsEodReconRequest(input: MobileV2EorRecon, key: string) {
  if (input.cashByCurrency === null) throw mobileV2MalformedPayload("resolve_fieldops_eor_v1");
  const params = {
    p_parcels_count: input.parcelsCount,
    p_mismatch_count: input.mismatchCount,
    p_wallet_status: input.walletStatus,
    p_route_run_id: input.routeRunId ?? null,
    p_idempotency_key: key,
  };
  return input.cashByCurrency === undefined
    ? {
        rpc: "submit_fieldops_eod_recon_v1",
        params: { ...params, p_cash_declared: input.cashDeclared, p_cash_counted: input.cashCounted },
      }
    : {
        rpc: "submit_fieldops_eod_recon_v2",
        params: { ...params, p_cash_by_currency: input.cashByCurrency },
      };
}

export function useFieldopsSubmitEodReconMutation(
  options?: WriteMutationOptions<MobileV2EorRecon>,
): UseMutationResult<MobileV2WriteEnvelope, Error, MobileV2EorRecon> {
  const ctx = useMobileV2Rpc();
  return useMutation<MobileV2WriteEnvelope, Error, MobileV2EorRecon>({
    ...(options ?? {}),
    mutationFn: async (input) => {
      const { rpc, params } = fieldopsEodReconRequest(input, newIdempotencyKey());
      const hasVariance = input.cashByCurrency === undefined
        ? input.cashCounted !== input.cashDeclared
        : input.cashByCurrency?.some((entry) => entry.counted !== entry.declared);
      const state = hasVariance ? "eod-variance" : "eod-balanced";
      if (isPreviewMode(ctx.supabase)) {
        return previewEnvelope(state);
      }
      return parseWriteEnvelope(await callRpcOrEnqueue(ctx, rpc, params), state);
    },
  });
}

// ---------------------------------------------------------------------------
// Policy resolver — replace FE-side MOBILE_V2_*_DEFAULT_POLICY consumers
// with this hook so live screens read DB-driven policy via scoped RPCs.
// The supplied fallback keeps preview mode usable and handles missing rows
// for non-critical callers. Production-critical callers set
// `requireResolved` to fail closed instead of rendering shadow defaults.
//
// AGENTS.md "zero hardcoding": parsers are config-driven via DB rows;
// this hook is the bridge that makes the parsers actually run against
// live data instead of FE constants.
// ---------------------------------------------------------------------------

const FIELDOPS_POLICY_RPCS = {
  map_policy: "resolve_map_policy",
  scan_policy: "resolve_scan_policy",
  mobile_pod_policy: "resolve_mobile_pod_policy_v1",
  mobile_loader_policy: "resolve_mobile_loader_policy_v1",
  mobile_incident_policy: "resolve_mobile_incident_policy_v1",
  pickup_policy: "resolve_pickup_policy",
  mobile_damage_severity_policy: "resolve_mobile_damage_severity_policy_v1",
  delivery_slot_policy: "resolve_delivery_slot_policy_v1",
  mobile_support_policy: "resolve_mobile_support_policy_v1",
  communication_policy: "resolve_communication_policy",
  driver_safety_policy: "resolve_driver_safety_policy",
} as const;

type FieldopsPolicyCategory = keyof typeof FIELDOPS_POLICY_RPCS;
type FieldopsPolicyContext = Pick<MobileV2RpcContext, "supabase" | "policyContext">;

function callFieldopsPolicyRpc(ctx: FieldopsPolicyContext, category: FieldopsPolicyCategory) {
  return callRpc({
    supabase: ctx.supabase,
    schema: "api",
    name: FIELDOPS_POLICY_RPCS[category],
    params: { p_context: ctx.policyContext ?? {} },
  });
}

function firstFieldopsPolicyRow(raw: unknown): unknown {
  return Array.isArray(raw) ? raw[0] : raw;
}

export interface UseFieldopsPolicyOptions<T> {
  readonly category: FieldopsPolicyCategory;
  /** Parse the raw `value` jsonb into the typed policy shape. */
  readonly parse: (value: unknown) => T;
  /** Default policy used in preview mode, and for non-strict live fallback. */
  readonly fallback: T;
  /** When true, live backend mode fails closed instead of rendering fallback policy. */
  readonly requireResolved?: boolean;
  readonly enabled?: boolean;
  /** Pass-through useQuery overrides. */
  readonly query?: Omit<UseQueryOptions<T, Error>, "queryKey" | "queryFn">;
}

export async function resolveFieldopsPolicyValue<T>(params: {
  readonly ctx: FieldopsPolicyContext;
  readonly category: FieldopsPolicyCategory;
  readonly parse: (value: unknown) => T;
  readonly fallback: T;
  readonly requireResolved?: boolean;
}): Promise<T> {
  if (isPreviewMode(params.ctx.supabase)) return params.fallback;
  const row = firstFieldopsPolicyRow(await callFieldopsPolicyRpc(params.ctx, params.category));
  if (row === null || row === undefined || typeof row !== "object") {
    if (params.requireResolved === true) {
      throw new Error(`mobile_v2_policy: ${params.category} did not resolve a settings row`);
    }
    return params.fallback;
  }
  const value = (row as Record<string, unknown>).value;
  if (value === undefined || value === null) {
    if (params.requireResolved === true) {
      throw new Error(`mobile_v2_policy: ${params.category} resolved without a value`);
    }
    return params.fallback;
  }
  try {
    return params.parse(value);
  } catch (error) {
    if (params.requireResolved === true) {
      throw new Error(
        `mobile_v2_policy: ${params.category} value failed validation - ${
          error instanceof Error ? error.message : "invalid policy"
        }`,
      );
    }
    return params.fallback;
  }
}

export function fieldopsPolicyScope(ctx: Pick<MobileV2RpcContext, "activeRole" | "policyContext">) {
  return [ctx.activeRole, ctx.policyContext ?? null] as const;
}

export function useFieldopsPolicy<T>(
  options: UseFieldopsPolicyOptions<T>,
): UseQueryResult<T, Error> {
  const ctx = useMobileV2Rpc();
  const roleRestrictedForSupervisor =
    !isDriverRoleSettledForRpc(ctx) &&
    (options.category === "mobile_support_policy" ||
      options.category === "communication_policy" ||
      options.category === "driver_safety_policy");
  const callerEnabled = options.enabled ?? options.query?.enabled ?? true;
  return useQuery<T, Error>({
    ...(options.query ?? {}),
    queryKey: ["mobile-v2", "policy", options.category, ...fieldopsPolicyScope(ctx)],
    enabled: callerEnabled && !roleRestrictedForSupervisor,
    queryFn: async () =>
      resolveFieldopsPolicyValue({
        ctx,
        category: options.category,
        parse: options.parse,
        fallback: options.fallback,
        requireResolved: options.requireResolved,
      }),
  });
}

/** The `tenant_currency` setting's ISO code; null when it is missing or malformed. */
export function parseTenantCurrency(value: unknown): string | null {
  const code = asNonEmpty(asRecord(value)?.iso_code)?.trim().toUpperCase() ?? "";
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

export function parseTenantTimeZone(value: unknown): string | null {
  const zone = asNonEmpty(asRecord(value)?.iana)?.trim() ?? "";
  return readTimeZone(zone);
}

/**
 * The signed-in organization's configured currency (`tenant_currency`: platform default with a
 * per-organization override), for amounts whose record names none. Null while loading, when the
 * role may not read the setting, and in preview mode; callers then show no currency.
 *
 * The RPC resolves the caller's own organization from an empty context, and rejects the
 * `user_id` that `policyContext` carries.
 */
export function useFieldopsTenantCurrency(options: { readonly enabled: boolean }): string | null {
  const ctx = useMobileV2Rpc();
  const query = useQuery<string | null, Error>({
    queryKey: ["mobile-v2", "tenant-currency", ...fieldopsPolicyScope(ctx)],
    enabled: options.enabled && !isPreviewMode(ctx.supabase),
    queryFn: async () => {
      const row = asRecord(firstFieldopsPolicyRow(await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name: "resolve_console_settings_v1",
        params: { p_category: "tenant_currency", p_context: {} },
      })));
      return parseTenantCurrency(row?.value);
    },
  });
  return query.data ?? null;
}

export function useFieldopsTenantTimeZone(options: { readonly enabled: boolean }): string | null {
  const ctx = useMobileV2Rpc();
  const query = useQuery<string | null, Error>({
    queryKey: ["mobile-v2", "tenant-time-zone", ...fieldopsPolicyScope(ctx)],
    enabled: options.enabled && !isPreviewMode(ctx.supabase),
    queryFn: async () => {
      const row = asRecord(firstFieldopsPolicyRow(await callRpc({
        supabase: ctx.supabase,
        schema: "api",
        name: "resolve_console_settings_v1",
        params: { p_category: "tenant_default_timezone", p_context: {} },
      })));
      return parseTenantTimeZone(row?.value);
    },
  });
  return query.data ?? null;
}

// ---------------------------------------------------------------------------
// Query client helper — exported so the app can wire a single instance.
// Callers may import @tanstack/react-query QueryClientProvider directly
// with their own client; this is a convenience builder with sensible
// defaults for the V2 surfaces.
// ---------------------------------------------------------------------------

export function buildMobileV2QueryClientOptions(): NonNullable<ConstructorParameters<typeof QueryClient>[0]> {
  return {
    defaultOptions: {
      queries: {
        // Tasks/pickups list views update at most a few times per minute;
        // 30 s staleTime + 60 s gcTime gives a snappy UI without hammering
        // the RPC.
        staleTime: 30_000,
        gcTime: 60_000,
        // Always refetch on mount so a returning driver sees current state.
        refetchOnMount: "always",
        // Off by default — RN screens manage their own focus refresh.
        refetchOnWindowFocus: false,
        retry: 1,
      },
      // Mutations must run their mutationFn while offline so
      // callRpcOrEnqueue can durably persist writes in the device outbox.
      // Leaving TanStack Query in its default "online" mode pauses the
      // mutation in memory and loses it when the app reloads.
      mutations: {
        networkMode: "always",
      },
    },
  };
}
