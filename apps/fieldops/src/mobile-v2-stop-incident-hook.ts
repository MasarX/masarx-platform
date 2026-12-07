// React hook controller for FieldOps V2 stop-scoped incident reporting and
// actor-scoped stop history readback (#991). Keeps `mobile-v2-preview-screen.tsx`
// compact while reusing the established F619 server contracts.

import * as React from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { KeyValueStore, OutboxEntry } from "@masarx/mobile-core";

import {
  activateCompletionReadbackScope,
  completionReadbackScopeVersion,
  incidentSuccessObserver,
  resolveVerifiedCompletionScope,
  type CompletionScope,
} from "./mobile-completion-readback-storage";
import {
  MOBILE_V2_ROUTE_STOP_INCIDENT_TYPE_CATEGORY,
  isMobileV2IncidentUuid,
  mapRouteStopIncidentLookupToTypes,
  readMobileV2StopIncidentHistory,
  readMobileV2StopSourceTask,
  resolveMobileV2StopIncidentDisplayState,
  type MobileV2StopIncidentHistoryItem,
  type MobileV2StopIncidentHistoryState,
  type MobileV2StopSourceTask,
} from "./mobile-v2-incident-evidence";
import type { MobileV2IncidentType } from "./mobile-v2-incident-types";
import {
  useFieldopsLookupValues,
  type MobileV2LookupValue,
  type MobileV2OutboxEntryView,
  type MobileV2SupabaseClient,
} from "./mobile-v2-rpc-hooks";

const EMPTY_HISTORY_ITEMS: ReadonlyArray<MobileV2StopIncidentHistoryItem> = Object.freeze([]);

export async function resolveMobileV2IncidentScope(
  supabase: MobileV2SupabaseClient | null,
): Promise<CompletionScope | null> {
  if (supabase === null) return null;
  const auth = (supabase as unknown as { auth?: { getUser?: unknown } }).auth;
  if (auth === undefined || typeof auth.getUser !== "function") {
    return null;
  }
  return resolveVerifiedCompletionScope(
    supabase as unknown as Parameters<typeof resolveVerifiedCompletionScope>[0],
  );
}

export function readOrganizationIdFromCompletionScope(
  scope: CompletionScope | null,
): string | null {
  if (scope === null) return null;
  try {
    const parsed = JSON.parse(scope.scope) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && isMobileV2IncidentUuid(parsed[0])) {
      return parsed[0];
    }
  } catch {
    return null;
  }
  return null;
}

export function createMobileV2IncidentOutboxObserver(
  cacheStore: KeyValueStore | null,
  supabase: MobileV2SupabaseClient | null,
): ((entry: MobileV2OutboxEntryView, result: unknown) => Promise<void>) | undefined {
  if (cacheStore === null || supabase === null) return undefined;
  const observe = incidentSuccessObserver(cacheStore, () => resolveMobileV2IncidentScope(supabase));
  return async (entry, result) => {
    await observe(entry as unknown as OutboxEntry, result);
  };
}

export interface UseMobileV2StopIncidentControllerInput {
  readonly isShowcase: boolean;
  readonly supabase: MobileV2SupabaseClient | null;
  readonly activeRole: string;
  readonly cacheStore: KeyValueStore | null;
  readonly online: boolean;
  readonly activeTabId: string;
  readonly activeStopId: string | null;
  readonly incidentStopId: string | null;
  readonly incidentSheetOpen: boolean;
}

export interface MobileV2StopIncidentController {
  readonly targetStopId: string | null;
  readonly scope: CompletionScope | null;
  readonly sourceTask: MobileV2StopSourceTask | null;
  readonly stopIncidentTypes: ReadonlyArray<MobileV2IncidentType>;
  readonly stopTypesQuery: UseQueryResult<ReadonlyArray<MobileV2LookupValue>, Error>;
  readonly historyState: MobileV2StopIncidentHistoryState | null;
  readonly refetchHistory: () => Promise<ReadonlyArray<MobileV2StopIncidentHistoryItem> | null>;
  readonly readScope: () => Promise<CompletionScope | null>;
}

export function useMobileV2StopIncidentController(
  input: UseMobileV2StopIncidentControllerInput,
): MobileV2StopIncidentController {
  const targetStopId =
    input.incidentStopId ?? (input.activeTabId === "mobile-stop" ? input.activeStopId : null);
  const stopContextActive =
    !input.isShowcase &&
    input.supabase !== null &&
    isMobileV2IncidentUuid(targetStopId);

  const readScope = React.useCallback(
    () => resolveMobileV2IncidentScope(input.supabase),
    [input.supabase],
  );

  const scopeQuery = useQuery<CompletionScope | null, Error>({
    queryKey: ["mobile-v2", "stop-incident-scope", input.activeRole],
    queryFn: readScope,
    enabled: stopContextActive,
    staleTime: 60_000,
    retry: false,
  });

  const verifiedScope = scopeQuery.data ?? null;

  React.useEffect(() => {
    if (verifiedScope !== null) {
      activateCompletionReadbackScope(verifiedScope.actor, verifiedScope.scope);
    }
  }, [verifiedScope]);

  const sourceTaskQuery = useQuery<MobileV2StopSourceTask | null, Error>({
    queryKey: [
      "mobile-v2",
      "stop-incident-source-task",
      targetStopId,
      verifiedScope?.actor ?? null,
    ],
    queryFn: async () => {
      if (input.supabase === null || targetStopId === null || verifiedScope === null) return null;
      return readMobileV2StopSourceTask({
        supabase: input.supabase,
        routeStopId: targetStopId,
        actorUserId: verifiedScope.actor,
      });
    },
    enabled: stopContextActive && verifiedScope !== null,
    staleTime: 0,
    retry: false,
  });

  const sourceTask = sourceTaskQuery.data ?? null;

  const stopTypesQuery = useFieldopsLookupValues(MOBILE_V2_ROUTE_STOP_INCIDENT_TYPE_CATEGORY, {
    enabled:
      !input.isShowcase &&
      input.incidentSheetOpen &&
      isMobileV2IncidentUuid(input.incidentStopId),
  });

  const stopIncidentTypes = React.useMemo(
    () => mapRouteStopIncidentLookupToTypes(stopTypesQuery.data ?? []),
    [stopTypesQuery.data],
  );

  const identity = JSON.stringify([
    verifiedScope?.actor ?? "",
    verifiedScope?.scope ?? "",
    targetStopId ?? "",
    sourceTask?.id ?? "",
  ]);
  const currentIdentityRef = React.useRef(identity);
  currentIdentityRef.current = identity;

  const historyQuery = useQuery<ReadonlyArray<MobileV2StopIncidentHistoryItem> | null, Error>({
    queryKey: [
      "mobile-v2",
      "stop-incident-history",
      targetStopId,
      verifiedScope?.actor ?? null,
      verifiedScope?.scope ?? null,
      sourceTask?.id ?? null,
      input.online,
    ],
    queryFn: async () => {
      if (
        input.supabase === null ||
        input.cacheStore === null ||
        verifiedScope === null ||
        sourceTask === null ||
        targetStopId === null
      ) {
        return EMPTY_HISTORY_ITEMS;
      }
      const capturedIdentity = identity;
      const capturedEpoch = completionReadbackScopeVersion();
      return readMobileV2StopIncidentHistory({
        supabase: input.supabase,
        cacheStore: input.cacheStore,
        online: input.online,
        actor: verifiedScope.actor,
        scope: verifiedScope.scope,
        sourceTaskId: sourceTask.id,
        routeStopId: targetStopId,
        readScope,
        isCurrent: () =>
          capturedIdentity === currentIdentityRef.current &&
          capturedEpoch === completionReadbackScopeVersion(),
      });
    },
    enabled:
      stopContextActive &&
      input.cacheStore !== null &&
      verifiedScope !== null &&
      sourceTask !== null,
    staleTime: 0,
    retry: false,
  });

  const historyState = React.useMemo<MobileV2StopIncidentHistoryState | null>(() => {
    if (!stopContextActive) return null;
    const displayState = resolveMobileV2StopIncidentDisplayState(input.online, {
      isSuccess: historyQuery.isSuccess,
      isFetching: historyQuery.isFetching,
      isError: historyQuery.isError,
    });
    const items = historyQuery.data ?? EMPTY_HISTORY_ITEMS;
    return Object.freeze({
      displayState,
      items,
      sourceTaskId: sourceTask?.id ?? null,
      canReport: sourceTask !== null ? sourceTask.actionable : !sourceTaskQuery.isError,
      isRefreshing: historyQuery.isFetching,
    });
  }, [
    historyQuery.data,
    historyQuery.isError,
    historyQuery.isFetching,
    historyQuery.isSuccess,
    input.online,
    sourceTask,
    sourceTaskQuery.isError,
    stopContextActive,
  ]);

  const refetchHistory = React.useCallback(async () => {
    const result = await historyQuery.refetch();
    return result.data ?? null;
  }, [historyQuery]);

  return {
    targetStopId,
    scope: verifiedScope,
    sourceTask,
    stopIncidentTypes,
    stopTypesQuery,
    historyState,
    refetchHistory,
    readScope,
  };
}
