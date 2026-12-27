// The hub and loader screens inside the live shell: load list, bay board, bay
// detail, inbound dock, a trip's parcel list and the loader's day count. The
// shell renders `screen` when one of these tabs is open, and `sheets` always.

import * as React from "react";
import { Text as NativeText } from "react-native";

import {
  MOBILE_V2_PREVIEW_BAY_DETAIL_INDUCTIONS,
  MOBILE_V2_PREVIEW_INBOUND_DOCK,
  MOBILE_V2_PREVIEW_LOADER_MANIFEST,
  MOBILE_V2_PREVIEW_MANIFEST_DETAIL_LINES,
} from "./fixtures";
import { formatFieldOpsTemplate, type FieldOpsStrings } from "./i18n";
import { formatMobileV2UserError, readRpcErrorFields } from "./mobile-display-error";
import { buildRouteLoadAction, type RouteLoadActionInput } from "./mobile-route-load-manifest";
import { MobileV2BayBoardScreen, type MobileV2BayEntry } from "./mobile-v2-bay-board-screen";
import { MobileV2BayDetailScreen } from "./mobile-v2-bay-detail-screen";
import { MobileV2BottomSheet } from "./mobile-v2-bottom-sheet";
import {
  parseHubBayDetail,
  parseHubDayCount,
  parseHubDock,
  parseHubLoadList,
  parseHubTripManifest,
  useHubRead,
  useHubWrite,
  type HubBayDetail,
  type HubDayCountRow,
  type HubLoadParcel,
  type HubTruck,
} from "./mobile-v2-hub-rpc";
import { joinHkFacts } from "./mobile-v2-hub-kit";
import { MobileV2InboundDockScreen } from "./mobile-v2-inbound-dock-screen";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import { MobileV2LoaderManifestScreen } from "./mobile-v2-loader-manifest-screen";
import { MobileV2ManifestDetailScreen } from "./mobile-v2-manifest-detail-screen";
import { formatMobileV2Bay, formatMobileV2Number, formatMobileV2ParcelCount } from "./mobile-v2-ops-helpers";
import { readMobileV2PolicyContextId } from "./mobile-v2-pod-artifacts";
import { FxButton } from "./mobile-v2-primitives";
import { useMobileV2Receiving } from "./mobile-v2-receiving";
import { isMobileV2ListLoading, useMobileV2Rpc } from "./mobile-v2-rpc-hooks";
import { MobileV2EODReconSheet } from "./mobile-v2-sheet-eod-recon";
import { MobileV2NoteSheet } from "./mobile-v2-sheet-note";
import { MobileV2ReceiveSheet } from "./mobile-v2-sheet-receive";
import { MobileV2TransferSheet } from "./mobile-v2-sheet-transfer";
import type { MobileV2SortationBay } from "./mobile-v2-sortation-screen";
import { createFieldOpsText } from "./mobile-v2-text";
import { MOBILE_V2_FONT_SANS, MOBILE_V2_TYPE_SIZES, type MobileV2Theme } from "./mobile-v2-themes";

const Text = createFieldOpsText(NativeText);

const SAMPLE_BAY: HubBayDetail = {
  count: MOBILE_V2_PREVIEW_BAY_DETAIL_INDUCTIONS.length,
  parcels: MOBILE_V2_PREVIEW_BAY_DETAIL_INDUCTIONS,
};
const SAMPLE_LOAD_LIST: ReadonlyArray<HubLoadParcel> = MOBILE_V2_PREVIEW_LOADER_MANIFEST.map((p) => ({
  routeStopId: p.destStopId, boxId: p.id, route: "RT-0502-A", stop: Number(p.destStopId.slice(-3)), barcode: p.id,
  weightKg: p.weightKg, cold: p.cold, status: p.scanned ? "scanned" : "pending",
}));
const SAMPLE_DOCK: ReturnType<typeof parseHubDock> = {
  hub: MOBILE_V2_PREVIEW_INBOUND_DOCK.dockLabel,
  trucks: MOBILE_V2_PREVIEW_INBOUND_DOCK.trucks.map((t): HubTruck => ({
    id: t.id, code: t.id, origin: t.leg.split(" → ")[0] ?? null, vehicle: t.vehicle, driver: t.driver,
    stage: t.stage as HubTruck["stage"], sealNo: t.sealNo, etaMin: t.etaMin, plannedArrive: t.plannedArrive,
    expected: t.totalParcels, received: 0,
  })),
};
const SAMPLE_TRIP_MANIFEST = parseHubTripManifest({
  load_manifest: {
    can_record_actions: true,
    parcels: MOBILE_V2_PREVIEW_MANIFEST_DETAIL_LINES.map((l) => ({
      route_stop_id: "sample-stop", shipment_box_id: l.id, barcode: l.id, status: l.status,
    })),
  },
});
const SAMPLE_DAY_COUNT: ReadonlyArray<HubDayCountRow> = [
  { id: "received", count: 142, expected: 142 },
  { id: "loaded", count: 128, expected: 130 },
  { id: "missing", count: 0, expected: 0 },
];

export interface MobileV2HubScreen {
  readonly title: string;
  readonly sub: string;
  readonly onBack: () => void;
  readonly body: React.ReactElement;
}

interface ScanRequest {
  /** Bay the scans go into; null leaves the choice to the loader's current bay. */
  readonly bay: string | null;
  readonly action: "sort" | "load" | null;
  readonly returnTab: string;
  readonly tab?: "mobile-loader-scan" | "mobile-scan";
}

export interface UseMobileV2HubInput {
  readonly theme: MobileV2Theme;
  readonly locale: string;
  readonly strings: FieldOpsStrings;
  readonly activeTabId: string;
  readonly setActiveTabId: (id: string) => void;
  /** The sortation read the shell already holds; it lists the bays. */
  readonly sortation: {
    readonly data: { readonly bays: ReadonlyArray<MobileV2SortationBay> } | undefined;
    readonly isLoading: boolean;
    readonly isError: boolean;
    readonly error: unknown;
    readonly refetch: () => unknown;
  };
  readonly trip: { readonly id: string; readonly leg: string } | null;
  readonly refetchTrips: () => unknown;
  /** The person's own route, the only one the scanner can load. */
  readonly routeRunId: string | null;
  readonly sortEnabled: boolean;
  readonly hasUnsentScans: boolean;
  readonly deviceId: string | null;
  readonly online: boolean;
  readonly clearScans: () => void;
  readonly setScanAction: (action: string) => void;
  readonly notify: (message: string, kind: "success" | "info" | "warning" | "danger") => void;
}

export function useMobileV2Hub(input: UseMobileV2HubInput) {
  const { theme, locale, strings, activeTabId, setActiveTabId, notify, sortation } = input;
  const copy = strings.loaderHub;
  const rpc = useMobileV2Rpc();
  const isShowcase = rpc.supabase === null;
  const write = useHubWrite();
  const receiving = useMobileV2Receiving(input);

  const [bayId, setBayId] = React.useState("");
  const [bayReturnTab, setBayReturnTab] = React.useState("mobile-bay-board");
  const [sheet, setSheet] = React.useState<"seal" | "move" | "receive" | "count" | "report" | null>(null);
  const [selectedIds, setSelectedIds] = React.useState<ReadonlyArray<string>>([]);
  const [targetBayId, setTargetBayId] = React.useState<string | null>(null);
  const [truckId, setTruckId] = React.useState<string | null>(null);
  const [sealNo, setSealNo] = React.useState("");
  const [note, setNote] = React.useState("");
  const [sheetError, setSheetError] = React.useState<string | undefined>(undefined);
  const [scan, setScan] = React.useState<ScanRequest | null>(null);
  const lastScanBay = React.useRef<string | null>(null);

  const onBayTab = activeTabId === "mobile-bay-board" || activeTabId === "mobile-bay-detail";
  const isScanTab = activeTabId === "mobile-loader-scan" || activeTabId === "mobile-scan";
  React.useEffect(() => {
    // The chosen bay belongs to this one visit to the scanner.
    if (!isScanTab) setScan(null);
    setSheet(null);
  }, [activeTabId, isScanTab]);
  const refetchSortation = React.useRef(sortation.refetch);
  refetchSortation.current = sortation.refetch;
  React.useEffect(() => {
    if (onBayTab && !isShowcase) void refetchSortation.current();
  }, [onBayTab, isShowcase]);

  const bayRead = useHubRead({
    rpc: "resolve_fieldops_bay_detail_v1", params: { p_bay: bayId },
    enabled: activeTabId === "mobile-bay-detail" && bayId !== "", fixture: SAMPLE_BAY, parse: parseHubBayDetail,
  });
  const loadRead = useHubRead({
    rpc: "resolve_fieldops_loader_manifest_v1",
    enabled: activeTabId === "mobile-loader-manifest", fixture: SAMPLE_LOAD_LIST, parse: parseHubLoadList,
  });
  const dockRead = useHubRead({
    rpc: "resolve_fieldops_inbound_dock_v1",
    enabled: activeTabId === "mobile-inbound-dock", fixture: SAMPLE_DOCK, parse: parseHubDock,
  });
  const tripRead = useHubRead({
    rpc: "ui_route_run_execution_manifest_v1", params: { p_route_run_id: input.trip?.id ?? null },
    enabled: activeTabId === "mobile-manifest-detail" && input.trip !== null,
    fixture: SAMPLE_TRIP_MANIFEST, parse: parseHubTripManifest,
  });
  const countRead = useHubRead({
    rpc: "resolve_fieldops_loader_day_count_v1",
    enabled: sheet === "count", fixture: SAMPLE_DAY_COUNT, parse: parseHubDayCount,
  });

  const fill = (template: string, params: Record<string, string>): string =>
    formatFieldOpsTemplate(template, params, locale);
  const numeral = (value: number): string => formatMobileV2Number(value, locale);
  const bayName = (id: string): string => formatMobileV2Bay(id, locale);
  const parcelCount = (count: number): string => formatMobileV2ParcelCount(count, locale);
  const readError = (error: unknown): string => formatMobileV2UserError(error, copy.readFailed, copy.denied);
  const writeError = (error: unknown): string =>
    ["P0001", "23514"].includes(readRpcErrorFields(error).code ?? "")
      ? copy.changed
      : formatMobileV2UserError(error, copy.writeFailed, copy.denied);

  /** Runs a write; `onDone` gets the server's answer. A failure leaves the sheet open. */
  const submit = (
    name: string,
    build: (key: string) => Record<string, unknown>,
    onDone: (answer: Record<string, unknown>) => void,
    onFail: (message: string) => void = (message) => notify(message, "danger"),
  ): void => {
    setSheetError(undefined);
    void write.send(name, build).then(
      (answer) => { if (answer !== null) onDone(answer); },
      (error: unknown) => onFail(writeError(error)),
    );
  };

  const openScan = (request: ScanRequest): void => {
    if (request.action === "sort" && !input.sortEnabled) {
      notify(copy.sortOff, "warning");
      return;
    }
    // Scans read for one bay must not be sent into another.
    if (request.bay !== lastScanBay.current && input.hasUnsentScans) {
      input.clearScans();
      notify(copy.unsentCleared, "warning");
    }
    lastScanBay.current = request.bay;
    if (request.action !== null) input.setScanAction(request.action);
    setScan(request);
    setActiveTabId(request.tab ?? "mobile-loader-scan");
  };
  const chooseBay = (): void => {
    notify(copy.chooseBay, "info");
    setActiveTabId("mobile-bay-board");
  };
  const openBay = (id: string, returnTab: string): void => {
    setBayId(id);
    setBayReturnTab(returnTab);
    setActiveTabId("mobile-bay-detail");
  };
  const toLoaderHome = (): void => setActiveTabId("mobile-loader-today");

  const wrap = (
    read: { readonly isLoading: boolean; readonly data: unknown; readonly isError: boolean; readonly error: unknown; readonly refetch: () => unknown },
    children: React.ReactNode,
  ): React.ReactElement => (
    <MobileV2ListStateView
      theme={theme}
      locale={locale}
      isLoading={isMobileV2ListLoading(read)}
      isError={read.isError}
      errorMessage={readError(read.error)}
      onRetry={() => { void read.refetch(); }}
    >
      {read.data === undefined ? null : children}
    </MobileV2ListStateView>
  );

  const bays = sortation.data?.bays ?? [];
  const bay = bays.find((b) => b.id === bayId);
  const bayParcels = bayRead.data?.parcels ?? [];
  const loadList = loadRead.data ?? [];
  const truck = dockRead.data?.trucks.find((t) => t.id === truckId);
  const manifest = tripRead.data;
  const userId = readMobileV2PolicyContextId(rpc.policyContext, "user_id");
  const organizationId = readMobileV2PolicyContextId(rpc.policyContext, "organization_id");

  const recordTripAction = (action: RouteLoadActionInput, onDone: () => void, onFail?: (message: string) => void): void => {
    const routeRunId = input.trip?.id;
    if (routeRunId === undefined) return;
    submit(
      "ui_record_route_load_action_v1",
      (key) => buildRouteLoadAction(action, {
        routeRunId, userId: userId ?? "sample", organizationId: organizationId ?? "sample", requestId: key || "pending",
      }).args,
      onDone,
      onFail,
    );
  };

  const buildScreen = (): MobileV2HubScreen | null => {
    if (activeTabId === "mobile-bay-board") {
      return {
        title: strings.loaderToday.quickActionTiles.bayBoard,
        sub: sortation.data === undefined ? "" : fill(copy.baysSub, { count: numeral(bays.length) }),
        onBack: toLoaderHome,
        body: wrap(sortation, (
          <MobileV2BayBoardScreen
            theme={theme}
            locale={locale}
            bays={bays.map((b): MobileV2BayEntry => ({
              id: b.id,
              driver: b.driver ?? (b.transfer || b.exception ? b.label : null),
              note: b.count > 0 ? parcelCount(b.count) : undefined,
              route: b.routeId,
              status: b.status ?? (b.count > 0 ? "waiting" : "free"),
              pct: b.loadedPct ?? 0,
            }))}
            onOpenBay={(id) => openBay(id, "mobile-bay-board")}
          />
        )),
      };
    }
    if (activeTabId === "mobile-bay-detail") {
      const count = bayRead.data?.count ?? 0;
      return {
        title: joinHkFacts([fill(strings.loaderScan.bay, { bay: bayName(bayId) }), bay?.driver ?? bay?.label ?? ""], locale),
        sub: bay?.routeId ?? "",
        onBack: () => setActiveTabId(bayReturnTab),
        body: wrap(bayRead, (
          <MobileV2BayDetailScreen
            theme={theme}
            locale={locale}
            bayId={bayId}
            bayLabel={bay?.driver ?? bay?.label ?? bayId}
            routeId={bay?.routeId ?? null}
            transfer={bay?.transfer ?? false}
            exception={bay?.exception ?? false}
            count={count}
            capacity={bay === undefined || bay.capacityKnown === false ? null : bay.capacity}
            recent={bayParcels}
            onContinue={() => openScan({ bay: bayId, action: "sort", returnTab: "mobile-bay-detail" })}
            sealDisabled={count === 0 || write.busy}
            onSealBay={() => { setSheetError(undefined); setSheet("seal"); }}
            onMoveParcels={() => {
              setSelectedIds([]);
              setTargetBayId(null);
              setSheetError(undefined);
              setSheet("move");
            }}
          />
        )),
      };
    }
    if (activeTabId === "mobile-loader-manifest") {
      const hasManyRoutes = new Set(loadList.map((p) => p.route)).size > 1;
      return {
        title: strings.loaderToday.quickActionTiles.manifest,
        sub: loadRead.data === undefined ? "" : fill(copy.loadListSub, {
          parcels: parcelCount(loadList.length), routes: numeral(new Set(loadList.map((p) => p.route)).size),
        }),
        onBack: toLoaderHome,
        body: wrap(loadRead, (
          <MobileV2LoaderManifestScreen
            theme={theme}
            locale={locale}
            isMarking={write.busy}
            parcels={loadList.map((p) => ({
              id: `${p.routeStopId}:${p.boxId}`,
              code: p.barcode,
              destStopId: p.routeStopId,
              stopLabel: joinHkFacts([hasManyRoutes ? p.route : "", fill(copy.stopGroup, { stop: numeral(p.stop) })], locale),
              weightKg: p.weightKg,
              cold: p.cold,
              scanned: p.status === "scanned",
              missing: p.status === "missing",
            }))}
            onToggleMissing={(row) => {
              const parcel = loadList.find((p) => `${p.routeStopId}:${p.boxId}` === row.id);
              if (parcel === undefined) return;
              submit("mark_fieldops_load_parcel_v1", (key) => ({
                p_route_stop_id: parcel.routeStopId,
                p_shipment_box_id: parcel.boxId,
                p_action: parcel.status === "missing" ? "undo_missing" : "mark_missing",
                p_note: null,
                p_idempotency_key: key,
              }), () => notify(
                parcel.status === "missing" ? strings.loaderManifestScreen.notLoaded : strings.manifestDetailScreen.statusNotes.missing,
                "success",
              ));
            }}
            onScanNext={() => openScan({ bay: null, action: "load", returnTab: "mobile-loader-manifest" })}
          />
        )),
      };
    }
    if (activeTabId === "mobile-inbound-dock") {
      return {
        title: strings.loaderToday.quickActionTiles.inboundDock,
        sub: dockRead.data?.hub ?? "",
        onBack: toLoaderHome,
        body: wrap(dockRead, (
          <MobileV2InboundDockScreen
            theme={theme}
            locale={locale}
            dockLabel={dockRead.data?.hub ?? ""}
            trucks={(dockRead.data?.trucks ?? []).map((t) => ({
              id: t.id,
              code: t.code,
              leg: t.origin === null ? t.code : fill(copy.originFrom, { hub: t.origin }),
              vehicle: t.vehicle ?? "—",
              driver: t.driver ?? "—",
              totalParcels: t.expected,
              sealNo: t.sealNo,
              stage: t.stage,
              stageLabel: strings.trips.stage[t.stage],
              etaMin: t.etaMin,
              plannedArrive: t.plannedArrive,
            }))}
            onSelectTruck={(id) => {
              const chosen = dockRead.data?.trucks.find((t) => t.id === id);
              if (chosen?.stage === "in-transit") {
                notify(copy.notArrived, "info");
                return;
              }
              // With a parcel list, unloading is one scan for each parcel.
              if (chosen?.stage === "gate-out" && chosen.received !== null) {
                receiving.open({ type: "trip", id: chosen.id, code: chosen.code }, "mobile-inbound-dock");
                return;
              }
              setTruckId(id);
              setSealNo("");
              setSheetError(undefined);
              setSheet("receive");
            }}
          />
        )),
      };
    }
    if (activeTabId === "mobile-manifest-detail") {
      const leg = input.trip?.leg ?? "";
      const mark = (action: "mark_missing" | "undo_missing") => (key: string): void => {
        const parcel = manifest?.parcels.find((p) => p.key === key);
        if (parcel === undefined) return;
        recordTripAction({ action, routeStopId: parcel.routeStopId, parcelId: parcel.parcelId }, () => notify(
          action === "mark_missing" ? strings.manifestDetailScreen.statusNotes.missing : strings.loaderManifestScreen.notLoaded,
          "success",
        ));
      };
      return {
        title: strings.manifestDetailScreen.title,
        sub: leg,
        onBack: () => setActiveTabId("mobile-trip-detail"),
        body: wrap(tripRead, (
          <MobileV2ManifestDetailScreen
            theme={theme}
            locale={locale}
            manifestId={parcelCount(manifest?.totals.expected ?? 0)}
            tripLeg={leg}
            lines={(manifest?.parcels ?? []).map((p) => ({ id: p.key, code: p.barcode, status: p.status }))}
            readOnly={manifest?.canRecordActions !== true || (!isShowcase && (userId === null || organizationId === null))}
            isBusy={write.busy}
            onMarkMissing={mark("mark_missing")}
            onUndoMissing={mark("undo_missing")}
            onReportDiscrepancy={() => {
              setNote("");
              setSheetError(undefined);
              setSheet("report");
            }}
            onScanParcel={input.trip?.id !== input.routeRunId && !isShowcase ? undefined : () => openScan({
              bay: null, action: "load", returnTab: "mobile-manifest-detail", tab: "mobile-scan",
            })}
          />
        )),
      };
    }
    return null;
  };

  const sendReceipt = (step: "check-seal" | "close"): void => {
    if (truck === undefined) return;
    submit("receive_fieldops_inbound_trip_v1", (key) => ({
      p_trip_id: truck.id, p_step: step, p_seal_no: step === "check-seal" ? sealNo.trim() : null, p_idempotency_key: key,
    }), (answer) => {
      if (answer.state === "seal-mismatch") {
        setSheetError(copy.sealMismatch);
        return;
      }
      if (step === "check-seal" && truck.received !== null) {
        notify(strings.receiving.sealRecorded, "success");
        receiving.open({ type: "trip", id: truck.id, code: truck.code }, "mobile-inbound-dock");
      } else if (step === "check-seal") {
        notify(copy.sealAccepted, "success");
      } else {
        const missing = typeof answer.missing === "number" ? answer.missing : 0;
        notify(
          fill(missing > 0 ? copy.receivedShort : copy.receivedAll, { trip: truck.code, count: numeral(missing) }),
          missing > 0 ? "warning" : "success",
        );
        void input.refetchTrips();
      }
      setSheet(null);
    }, setSheetError);
  };

  const countRows = countRead.data ?? [];
  const missingCount = truck?.received == null ? 0 : Math.max(0, truck.expected - truck.received);
  const sheets = (
    <>
      <MobileV2BottomSheet
        theme={theme}
        visible={sheet === "seal"}
        onClose={() => setSheet(null)}
        title={fill(strings.bayDetailScreen.sealBayA11y, { bay: bayName(bayId) })}
        primary={(
          <FxButton
            theme={theme}
            variant="primary"
            full
            size="lg"
            disabled={write.busy}
            onPress={() => submit(
              "seal_fieldops_bay_v1",
              (key) => ({ p_bay: bayId, p_idempotency_key: key }),
              () => {
                setSheet(null);
                notify(fill(copy.sealed, { bay: bayName(bayId) }), "success");
                void sortation.refetch();
              },
              setSheetError,
            )}
          >
            {strings.bayDetailScreen.sealBay}
          </FxButton>
        )}
      >
        <Text
          accessibilityRole={sheetError === undefined ? undefined : "alert"}
          style={{ fontSize: MOBILE_V2_TYPE_SIZES.body, color: sheetError === undefined ? theme.ink : theme.danger, fontFamily: MOBILE_V2_FONT_SANS }}
        >
          {sheetError ?? fill(copy.sealConfirm, { parcels: parcelCount(bayRead.data?.count ?? 0) })}
        </Text>
      </MobileV2BottomSheet>
      <MobileV2TransferSheet
        theme={theme}
        locale={locale}
        visible={sheet === "move"}
        onClose={() => setSheet(null)}
        bayLabel={fill(strings.loaderScan.bay, { bay: bayName(bayId) })}
        parcels={bayParcels.map((p) => ({ id: p.id, sku: p.parcel, dest: p.dest }))}
        selectedIds={selectedIds}
        targetBays={bays.filter((b) => b.id !== bayId && b.status !== "maint").map((b) => ({
          id: b.id, label: fill(strings.loaderScan.bay, { bay: bayName(b.id) }),
        }))}
        targetBayId={targetBayId}
        onToggleParcel={(id) => setSelectedIds((ids) => ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])}
        onSelectBay={setTargetBayId}
        isBusy={write.busy}
        onConfirm={() => {
          // A refresh may have taken a chosen parcel out of the bay.
          const ids = selectedIds.filter((id) => bayParcels.some((p) => p.id === id));
          if (targetBayId === null || ids.length === 0) {
            setSelectedIds(ids);
            return;
          }
          submit("move_fieldops_bay_parcels_v1", (key) => ({
            p_induction_ids: ids, p_target_bay: targetBayId, p_idempotency_key: key,
          }), () => {
            setSheet(null);
            notify(fill(copy.moved, { parcels: parcelCount(ids.length), bay: bayName(targetBayId) }), "success");
            void sortation.refetch();
          }, setSheetError);
        }}
        errorMessage={sheetError}
      />
      {truck === undefined ? null : (
        <MobileV2ReceiveSheet
          theme={theme}
          locale={locale}
          visible={sheet === "receive"}
          onClose={() => setSheet(null)}
          subtitle={truck.code}
          step={truck.stage === "arrived" ? "seal" : "count"}
          supplier=""
          sealNo={sealNo}
          onSealNoChange={setSealNo}
          errorMessage={sheetError}
          isBusy={write.busy}
          countNote={truck.received === null ? copy.noParcelList : undefined}
          scannedCount={truck.received ?? 0}
          expectedCount={truck.expected}
          missingCount={missingCount}
          verifiedCount={truck.received ?? 0}
          onScanParcel={chooseBay}
          onConfirm={() => sendReceipt(truck.stage === "arrived" ? "check-seal" : "close")}
        />
      )}
      <MobileV2EODReconSheet
        theme={theme}
        locale={locale}
        visible={sheet === "count"}
        onClose={() => setSheet(null)}
        isBusy={write.busy || countRead.isFetching}
        statusMessage={
          countRead.isError ? readError(countRead.error)
            : countRead.data === undefined ? copy.counting
              : undefined
        }
        rows={countRead.isError ? [] : countRows.map((row) => ({
          id: row.id,
          label: row.id === "received" ? copy.rowReceived : row.id === "loaded" ? copy.rowLoaded : strings.manifestDetailScreen.statusNotes.missing,
          count: row.count,
          expected: row.expected,
          tone: row.count === row.expected ? "success" : row.id === "missing" ? "danger" : "warning",
        }))}
        onConfirm={() => submit(
          "submit_fieldops_loader_day_count_v1",
          (key) => ({ p_idempotency_key: key }),
          (answer) => {
            const differences = typeof answer.differences === "number"
              ? answer.differences
              : countRows.filter((row) => row.count !== row.expected).length;
            setSheet(null);
            notify(
              differences === 0 ? copy.countSent : fill(copy.countSentDifferences, { count: numeral(differences) }),
              differences === 0 ? "success" : "warning",
            );
          },
          setSheetError,
        )}
        errorMessage={sheetError}
      />
      <MobileV2NoteSheet
        theme={theme}
        locale={locale}
        visible={sheet === "report"}
        onClose={() => setSheet(null)}
        title={strings.manifestDetailScreen.reportDiscrepancy}
        subtitle={input.trip?.leg}
        prompt={copy.discrepancyPrompt}
        value={note}
        onChangeValue={setNote}
        confirmLabel={copy.sendReport}
        pending={write.busy}
        errorMessage={sheetError}
        onConfirm={() => recordTripAction({ action: "report_discrepancy", note }, () => {
          setSheet(null);
          notify(copy.reportSent, "success");
        }, setSheetError)}
      />
      {receiving.sheet}
    </>
  );

  return {
    screen: receiving.screen ?? buildScreen(),
    sheets,
    openBay,
    openScan,
    chooseBay,
    openTripManifest: () => setActiveTabId("mobile-manifest-detail"),
    openDayCount: () => { setSheetError(undefined); setSheet("count"); },
    /** The bay picked for this visit to the scanner, or null. */
    scanBay: scan?.bay ?? null,
    scanReturnTab: scan?.returnTab ?? null,
  };
}
