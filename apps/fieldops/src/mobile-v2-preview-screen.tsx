// Mobile V2 screen module. Exposes two entry points that share one
// `PreviewBody` interaction layer:
//   - `MobileV2PreviewScreen` — the web-only `?v2=preview` design showcase
//     (never rendered in production builds; the bootstrap gate is web-only).
//   - `MobileV2NativeShell` — the production V2 shell that `App.tsx` mounts
//     when `mobile_shell_policy.v2_enabled` resolves TRUE.
//
// `PreviewBody` therefore runs in BOTH contexts. In showcase mode the
// supabase client is null and every RPC hook short-circuits to a fixture;
// in the native shell it is a live client and the hooks read/write the
// canonical resolve_fieldops_* / submit_fieldops_* RPCs. Code in PreviewBody
// must never assume it is preview-only — write paths that target a backend
// UUID must guard against fixture identifiers (see `isMobileV2PersistedUuid`).

import * as React from "react";
import { decodeBase64ToArrayBuffer } from "./mobile-base64";
import { formatMobileV2UserError } from "./mobile-display-error";
import { Platform, Pressable, ScrollView, Text as NativeText, TextInput, View } from "react-native";
import { createFieldOpsText } from "./mobile-v2-text";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as Location from "expo-location";
import * as Network from "expo-network";
import { confirmMobileV2Action } from "./mobile-v2-confirm";
import { confirmMobileV2ClearDeadOutbox } from "./mobile-v2-outbox-clear-dead";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import type { MobileDisplayPolicy, MobileThemeMode } from "./mobile-shell-display";
import type { AppliedTheme, ThemeTokens } from "./mobile-theme";

import { FxIcon } from "./mobile-v2-icon";
import {
  FxButton,
  FxCard,
  FxChip,
  FxCol,
  FxIconButton,
  FxRow,
} from "./mobile-v2-primitives";
import {
  AppDrawer,
  BottomTabs,
  FxFrame,
  ScreenShell,
  ToastDescriptor,
  type MobileV2PolicyNoticeCode,
} from "./mobile-v2-shell";
import {
  collectMobileV2Capabilities,
  filterMobileV2Navigation,
  hasMobileV2Capability,
  localizeMobileV2Navigation,
  resolveMobileV2GatedTabAccess,
  parseMobileV2NavigationPayload,
  type MobileV2NavigationItem,
  type MobileV2NavigationSection,
} from "./mobile-v2-navigation";
import { createFieldOpsStorage } from "./mobile-storage";
import { createMobileAttestRpc } from "./mobile-attestation-envelope";
import { useMobileBackgroundLocationTracking } from "./mobile-background-location-lifecycle";
import { resolvePolicyRow } from "./mobile-policy-row";
import {
  isDeferredFieldOpsProof,
  MOBILE_SYNC_POLICY_STALE_TIME_MS,
  readMobileSyncPolicy,
} from "./mobile-sync-policy";
import { normalizeMobilePushPolicy, normalizePushToken } from "./mobile-push-policy";
import {
  buildMobilePushTokenSyncedEvent,
  isMobilePushDeviceEligible,
  shouldSyncMobilePushToken,
  useMobilePushTokenLifecycle,
} from "./mobile-push-registration";
import { flushPendingPushTokenClear, rememberStoredPushToken } from "./mobile-sign-out";
import { signOutMobileV2, type MobileV2LocalStores } from "./mobile-v2-sign-out";
import {
  MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
  MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY,
  MOBILE_V2_DEVICE_ID_STORAGE_KEY,
  MOBILE_V2_DRIVER_SHIFT_CLOSE_READBACK_FAILED_MESSAGE,
  buildMobileV2OpsSessionReadbackInput,
  buildMobileV2EndDriverShiftInput,
  buildMobileV2StartDriverShiftInput,
  confirmMobileV2DriverShiftStart,
  mobileV2DriverShiftCloseMatchesReadback,
  mobileV2DriverShiftReadinessAllowsStart,
  parseMobileV2OpsSessionReadback,
  readMobileV2ActiveDriverShift,
  type MobileV2ActiveDriverShift,
} from "./mobile-v2-driver-shift";
import { getMobileV2SessionMessage, type MobileV2SessionMessageCode } from "./mobile-v2-session-messages";
import { logDebugFailure } from "./mobile-debug";
import {
  MOBILE_V2_ROUTE_DEPARTURE_READBACK_FAILED_MESSAGE,
  buildMobileV2RouteDepartureMutationInput,
  mobileV2RouteHasDepartureReadback,
  mobileV2RouteHasManifestReadback,
  planMobileV2RouteLoadScans,
} from "./mobile-v2-route-departure";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  toMobileV2SystemChrome,
} from "./mobile-v2-display-prefs";
import { useReportMobileWebThemeColor } from "./mobile-web-theme-color";
import {
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_SPACING,
  MOBILE_V2_THEME_KEYS,
} from "./mobile-v2-themes";
import {
  MobileV2ThemeProvider,
  useMobileV2RouteDensity,
  useMobileV2Theme,
} from "./mobile-v2-theme-context";
import { MobileV2TasksScreen, type MobileV2TasksDataState } from "./mobile-v2-tasks-screen";
import { MobileV2LoginScreen, type MobileV2LoginStep } from "./mobile-v2-login-screen";
import { isMobileV2RpcAccessDenied, isMobileV2WriteQueued, useFieldopsTasksRpc } from "./mobile-v2-rpc-hooks";
import { useMobileV2DriverComms } from "./mobile-v2-driver-comms-panel";
import {
  filterMobileV2TasksByQuery,
  isMobileV2StopClosedState,
  resolveMobileV2ReturnReasonLabel,
  resolveMobileV2StopAllowedActions,
  resolveMobileV2StopCloseoutState,
  type MobileV2Task,
} from "./mobile-v2-tasks-types";
import { formatMobileV2StopHeader, MobileV2StopScreen, type MobileV2StopDetail } from "./mobile-v2-stop-screen";
import {
  resolveMobileV2SelectedStopParcelId,
  resolveMobileV2StopParcelChoice,
  type MobileV2StopParcelSelection,
} from "./mobile-v2-stop-parcel-status";
import {
  resolveContactlessSigningTaskId,
  useContactlessSigning,
} from "./mobile-contactless-signing";
import {
  MobileV2PodScreen,
  type MobileV2PodScanParcel,
} from "./mobile-v2-pod-screen";
import { MobileV2DeliveredScreen, type MobileV2DeliveredReceipt } from "./mobile-v2-delivered-screen";
import {
  buildMobileV2PodCloseoutEvidence,
  buildMobileV2PodFailureEvidence,
} from "./mobile-v2-pod-closeout-evidence";
import {
  MOBILE_V2_HANDOVER_MODE_CATEGORY,
  MOBILE_V2_PREVIEW_HANDOVER_MODES,
  resolveMobileV2PodProofRefusal,
} from "./mobile-v2-pod-handover";
import {
  buildMobileV2CleaningEvidenceStorageKey,
  buildMobileV2CashDropEvidenceStorageKey,
  buildMobileV2IstimaraStorageKey,
  buildMobileV2KycDocumentStorageKey,
  buildMobileV2PodArtifactBytes,
  buildMobileV2PodArtifactStorageKey,
  buildMobileV2VehiclePhotoStorageKey,
  readMobileV2PolicyContextId,
  type MobileV2PodArtifactCaptureInput,
  type MobileV2PodArtifactLocation,
  type MobileV2PodCapturedArtifact,
} from "./mobile-v2-pod-artifacts";
import {
  MOBILE_V2_POD_DEFAULT_POLICY,
  resolveMobileV2PodFailReasonLabel,
  parseMobileV2PodPolicy,
  resolveMobileV2PodPolicyForStop,
  type MobileV2PodMethod,
} from "./mobile-v2-pod-policy";
import {
  MOBILE_V2_DAMAGE_HOLD_DEFAULT_POLICY,
  parseMobileV2DamageHoldPolicy,
} from "./mobile-v2-damage-hold-policy";
import {
  MOBILE_V2_RESCHEDULE_DEFAULT_POLICY,
  buildMobileV2RescheduleReadback,
  buildMobileV2RescheduleWindows,
  mobileV2StopDetailMatchesRescheduleWindow,
  parseMobileV2ReschedulePolicy,
  type MobileV2RescheduleReadback,
} from "./mobile-v2-reschedule-policy";
import {
  MOBILE_V2_PICKUP_DEFAULT_FAILURE_REASONS,
  getMobileV2PickupFailureReasonLabel,
  parseMobileV2PickupFailureReasons,
  selectMobileV2PickupFailureReason,
} from "./mobile-v2-pickup-policy";
import {
  MOBILE_V2_POD_READBACK_FAILED_MESSAGE,
  mobileV2FindTerminalRouteStopStatus,
  mobileV2RouteHasStopStatus,
  mobileV2ShouldReturnToStopAfterTerminalReadback,
  refreshMobileV2PodReadback,
  mobileV2StopDetailHasCodCollectionReadback,
  mobileV2StopDetailHasPodReadback,
  mobileV2TasksHaveRouteStopStatus,
} from "./mobile-v2-pod-readback";
import {
  MOBILE_V2_TRIP_STAGE_READBACK_FAILED_MESSAGE,
  mobileV2TripsHaveStage,
} from "./mobile-v2-trip-readback";
import {
  MOBILE_V2_TAB_FLOW_REFETCH_STALE_MS,
  resolveMobileV2ActiveTabOrDefault,
  resolveMobileV2NavigationTargetId,
  shouldRefetchMobileV2TabOnFocus,
} from "./mobile-v2-tab-routing";
import {
  MobileV2LoaderScanScreen,
  type MobileV2LoaderScanEntry,
} from "./mobile-v2-loader-scan-screen";
import {
  loaderActionLabel,
  isLoaderActionEnabled,
  getLoaderActionSubmitRpc,
  MOBILE_V2_LOADER_DEFAULT_POLICY,
  parseMobileV2LoaderPolicy,
  limitLoaderPolicyToSubmittable,
  resolveEffectiveLoaderAction,
  type MobileV2LoaderSessionContext,
  type MobileV2LoaderScanMode,
} from "./mobile-v2-loader-policy";
import { joinHkFacts } from "./mobile-v2-hub-kit";
import { useMobileV2Hub } from "./mobile-v2-hub-screens";
import {
  buildMobileV2LoaderReadbackScans,
  isMobileV2LoaderReadbackScanEntry,
} from "./mobile-v2-loader-readback";
import {
  createMobileV2LoaderBarcodeScanEntry,
  createMobileV2LoaderScanIndex,
} from "./mobile-v2-loader-scan-input";
import {
  buildMobileV2StartLoaderSessionInput,
  type MobileV2ActiveLoaderSession,
} from "./mobile-v2-loader-session";
import { emitMobileV2TraceEvent } from "./mobile-v2-trace-context";
import { MobileV2DrivingLockScreen } from "./mobile-v2-driving-lock-screen";
import {
  resolveMobileV2LookupStopId,
  resolveMobileV2ScanActionKey,
  resolveMobileV2ScanTitle,
  useMobileV2ScanOriginTab,
} from "./mobile-v2-scan-entry";
import { resolveMobileV2DrivingLockNextStop, useMobileV2DrivingLock } from "./mobile-v2-driving-lock";
import {
  DEFAULT_MOBILE_DRIVER_SAFETY_POLICY,
  DEFAULT_MOBILE_MAP_POLICY,
  normalizeResolvedMobileMapPolicy,
} from "./mobile-shell-policy";
import {
  MobileV2PickupsScreen,
  formatMobileV2PickupWindow,
  type MobileV2Pickup,
  type MobileV2PickupsTab,
} from "./mobile-v2-pickups-screen";
import { MobileV2PickupDetailScreen } from "./mobile-v2-pickup-detail-screen";
import {
  MOBILE_V2_UNKNOWN_TRIP_DEST,
  MobileV2TripDetailScreen,
  MobileV2TripsScreen,
  formatMobileV2TripLeg,
  isMobileV2TripReadyToSeal,
  type MobileV2Trip,
  type MobileV2TripStage,
  type MobileV2TripsTab,
} from "./mobile-v2-trips-screen";
import {
  MobileV2SortationScreen,
  type MobileV2SortationBay,
  type MobileV2SortationInduction,
} from "./mobile-v2-sortation-screen";
import {
  MobileV2LookupScreen,
  type MobileV2LookupRecord,
  type MobileV2LookupRecent,
} from "./mobile-v2-lookup-screen";
import { MobileV2TodayScreen } from "./mobile-v2-today-screen";
import { selectMobileV2TodayTabProps } from "./mobile-v2-today-tab";
import {
  MobileV2CleaningScreen,
  type MobileV2CleaningItem,
  type MobileV2CleaningPhotoCapture,
} from "./mobile-v2-cleaning-screen";
import {
  MobileV2KycDocsScreen,
  type MobileV2KycDocumentCapture,
  type MobileV2KycDocSpec,
} from "./mobile-v2-kyc-docs-screen";
import {
  MobileV2KycVehicleScreen,
  type MobileV2IstimaraCapture,
  type MobileV2IstimaraStatus,
} from "./mobile-v2-kyc-vehicle-screen";
import {
  MobileV2KycVehiclePhotosScreen,
  type MobileV2VehicleAngle,
  type MobileV2VehicleAngleId,
  type MobileV2VehiclePhotoCapture,
} from "./mobile-v2-kyc-vehicle-photos-screen";
import {
  MobileV2PreShiftGateScreen,
  type MobileV2PreShiftBlocker,
  type MobileV2PreShiftCadenceSummary,
} from "./mobile-v2-pre-shift-gate-screen";
import { MobileV2PreShiftChecklistScreen } from "./mobile-v2-pre-shift-checklist-screen";
import {
  buildMobileV2KycDocs,
  localizeMobileV2PolicyItems,
  useMobileV2PreShiftChecks,
} from "./mobile-v2-start-of-day";
import {
  describeWalletEntry,
  MobileV2WalletScreen,
  type MobileV2WalletBalance,
  type MobileV2WalletBreakdownRow,
  type MobileV2WalletWeekBar,
} from "./mobile-v2-wallet-screen";
import {
  MobileV2ReturnsScreen,
  type MobileV2ReturnsReadback,
  type MobileV2ReturnsRtoStop,
  type MobileV2ReturnsStop,
} from "./mobile-v2-returns-screen";
import {
  MobileV2HubPickupScreen,
  type MobileV2HubPickupQueueItem,
} from "./mobile-v2-hub-pickup-screen";
import {
  MobileV2HoldQueueScreen,
  type MobileV2HoldDecisionSummary,
  type MobileV2HoldItem,
} from "./mobile-v2-hold-queue-screen";
import {
  readMobileV2HoldDecisionReadback,
  type MobileV2HoldDecisionAction,
} from "./mobile-v2-hold-decision-readback";
import {
  MobileV2CashDropScreen,
  type MobileV2CashDropLastDrop,
  type MobileV2CashDropPhotoCapture,
} from "./mobile-v2-cash-drop-screen";
import {
  MobileV2CodLedgerScreen,
  projectMobileV2CodLedgerTotals,
  type MobileV2CodLedgerStop,
} from "./mobile-v2-cod-ledger-screen";
import {
  formatFieldOpsCleaningCadence,
  formatMobileV2Amount,
  formatMobileV2Bay,
  formatMobileV2CodLedgerSubtitle,
  formatMobileV2CurrencyCompact,
  formatMobileV2HeaderCode,
  formatMobileV2Number,
  formatMobileV2ParcelCount,
  formatMobileV2PreShiftSubtitle,
  formatMobileV2WallClock,
  isolateFieldOpsValue,
  normalizeFieldOpsDigits,
  resolveMobileV2CashDropReadbacks,
  resolveMobileV2CashDropReadbacksByCurrency,
  resolveMobileV2CodHandovers,
} from "./mobile-v2-ops-helpers";
import { MobileV2SettlementsScreen } from "./mobile-v2-settlements-screen";
import {
  MobileV2EorScreen,
  type MobileV2EorChecklistItem,
  type MobileV2EorSummary,
} from "./mobile-v2-eor-screen";
import { MobileV2TripNavScreen } from "./mobile-v2-trip-nav-screen";
import {
  MobileV2RouteScreen,
  type MobileV2RouteManifestSummary,
  type MobileV2RouteStop,
  type MobileV2RouteSavedView,
} from "./mobile-v2-route-screen";
import {
  MobileV2MapScreen,
  type MobileV2MapLocationReadback,
} from "./mobile-v2-map-screen";
import {
  buildMobileV2StopLocationReadback,
  buildMobileV2RouteMapLocationError,
  buildMobileV2RouteMapReadback,
  buildMobileV2RouteStopStoredLabel,
  createMobileV2SaveLocationError,
  buildMobileV2NativeDeviceRegistrationPayload,
  formatMobileV2RouteMapLocationError,
  formatMobileV2SaveLocationMessage,
  formatMobileV2SaveLocationToast,
  MOBILE_V2_ROUTE_MAP_LAST_KNOWN_POSITION_OPTIONS,
  normalizeMobileV2DeviceId,
  normalizeMobileV2LocationAccuracy,
  normalizeMobileV2LocationHeading,
  normalizeMobileV2LocationNumber,
  normalizeMobileV2RouteMapStopId,
  resolveMobileV2RouteMapPosition,
  resolveMobileV2NativeShellDeviceId,
  type MobileV2StopLocationReadback,
} from "./mobile-v2-route-map-location";
import { MobileV2ListStateView } from "./mobile-v2-list-state-view";
import { MobileV2StopDetailStateView } from "./mobile-v2-stop-detail-state-view";
import {
  MOBILE_V2_PROFILE_TAB,
  MOBILE_V2_SETTINGS_TAB,
  MobileV2AccountSurface,
  isMobileV2AccountTab,
  mobileV2AccountHeader,
  useMobileV2AccountNav,
} from "./mobile-v2-account-surfaces";
import { MobileV2RoleGate, mobileV2NeedsRoleChoice } from "./mobile-v2-role-gate";
import {
  MobileV2MoreScreen,
  resolveMobileV2DrawerIdentity,
  type MobileV2DriverShiftPanel,
  type MobileV2LoaderSessionPanel,
  type MobileV2MoreIdentityState,
  type MobileV2MoreOutboxEntry,
} from "./mobile-v2-more-screen";
import {
  MobileV2SyncQueueScreen,
  type MobileV2SyncConnectivity,
  type MobileV2SyncEntry,
} from "./mobile-v2-sync-queue-screen";
import { MobileV2LoaderTodayScreen } from "./mobile-v2-loader-today-screen";
import { MobileV2RiderTodayScreen } from "./mobile-v2-rider-today-screen";
import { MobileV2SupervisorScreen } from "./mobile-v2-supervisor-screen";
import { MobileV2SavedViewsSheet } from "./mobile-v2-sheet-saved-views";
import { MobileV2TaskFiltersSheet } from "./mobile-v2-sheet-task-filters";
import { MobileV2PickerSheet } from "./mobile-v2-sheet-picker";
import { MobileV2NoteSheet } from "./mobile-v2-sheet-note";
import { MobileV2RescheduleSheet } from "./mobile-v2-sheet-reschedule";
import {
  MOBILE_V2_TASK_DEFAULT_VIEWS,
  MOBILE_V2_TASK_GROUP_OPTIONS,
  MOBILE_V2_TASK_SORT_OPTIONS,
  MOBILE_V2_ROUTE_GROUP_OPTIONS,
  MOBILE_V2_ROUTE_SORT_OPTIONS,
  MOBILE_V2_TASK_FILTER_FIELDS,
  applyMobileV2RouteView,
  applyMobileV2TaskFilters,
  applyMobileV2TaskGroups,
  applyMobileV2TaskSort,
  collectMobileV2TaskAreas,
  countMobileV2TaskFilters,
  getMobileV2RouteGroupLabel,
  getMobileV2RouteSortLabel,
  getMobileV2RouteViewName,
  getMobileV2TaskFilterFieldLabel,
  getMobileV2TaskFilterOptionLabel,
  getMobileV2TaskGroupLabel,
  formatMobileV2ListCount,
  formatMobileV2ListSubtitle,
  getMobileV2GroupHint,
  getMobileV2TaskSortHint,
  getMobileV2TaskSortLabel,
  getMobileV2TaskViewName,
  projectMobileV2PickupMap,
  projectMobileV2RouteMap,
  type MobileV2TaskFilterState,
  type MobileV2TaskBoardSavedView,
  type MobileV2TaskGroupKey,
  type MobileV2TaskSortKey,
  type MobileV2RouteListView,
  type MobileV2RouteGroupKey,
  type MobileV2RouteSortKey,
} from "./mobile-v2-tasks-views";
import {
  QueryClient,
  QueryClientProvider,
  hashKey,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  firstMobileUiEventType,
  normalizeMobileUiEvents,
  resolveMobileUiEventLogReadback,
  sanitizeMobileUiEventsForEnqueue,
  type MobileUiEventLogResult,
} from "./mobile-ui-event-log";
import {
  MobileV2RpcProvider,
  buildMobileV2QueryClientOptions,
  clearMobileV2DeadOutbox,
  drainMobileV2Outbox,
  getMobileV2SupabaseSchemaClient,
  isMobileV2ListLoading,
  isMobileV2PersistedUuid,
  resolveMobileV2StopDetailForRender,
  findMobileV2ReturnedStopAfterMark,
  findMobileV2PickupReadback,
  mobileV2CashDropMatchesWrite,
  mobileV2CleaningMatchesWrite,
  mobileV2DamageHoldMatchesWrite,
  mobileV2IncidentMatchesWrite,
  mobileV2KycDocMatchesWrite,
  mobileV2KycVehicleMatchesWrite,
  mobileV2PreShiftReadbackConfirmsHealthOk,
  mobileV2PreShiftMatchesWrite,
  mobileV2VehiclePhotosMatchWrite,
  mobileV2WalletWithdrawalMatchesWrite,
  refreshMobileV2QueriesAfterOutboxDrain,
  resolveFieldopsSettlementsDisplayEnvelope,
  resolveFieldopsInductionBay,
  useFieldopsAdvanceTripStageMutation,
  useFieldopsActiveRoleRpc,
  useFieldopsCashDropRpc,
  useFieldopsEorRpc,
  useFieldopsHoldRpc,
  useFieldopsHubPickupRpc,
  useFieldopsInductParcelMutation,
  useFieldopsLookupRpc,
  useFieldopsMarkReturnReceivedMutation,
  useFieldopsPickupsRpc,
  useFieldopsConfirmRouteDepartureMutation,
  useFieldopsReleaseHubPickupMutation,
  useFieldopsRetryHubPickupCodeMutation,
  useFieldopsRecordLocationPingMutation,
  useFieldopsRecordRouteLoadScanMutation,
  useFieldopsLookupValues,
  type MobileV2LookupCache,
  useFieldopsRecordStopParcelScanMutation,
  isRetryableRpcError,
  useFieldopsRequestWalletWithdrawMutation,
  useFieldopsReturnsRpc,
  useFieldopsRouteRpc,
  useFieldopsSettlementsRpc,
  useFieldopsTenantCurrency,
  useFieldopsTenantTimeZone,
  useFieldopsSignCashDropMutation,
  useFieldopsSortationRpc,
  useFieldopsStopDetailRpc,
  useFieldopsNavigationRpc,
  useFieldopsIncidentTypesRpc,
  useFieldopsLatestIncidentRpc,
  useFieldopsLatestDamageHoldRpc,
  useFieldopsSubmitHoldDecisionMutation,
  useFieldopsSubmitSupervisorDecisionMutation,
  useFieldopsSubmitIncidentMutation,
  useFieldopsSubmitDamageHoldMutation,
  useFieldopsSubmitRescheduleMutation,
  useFieldopsSubmitProofMutation,
  useFieldopsSubmitEodReconMutation,
  useFieldopsLoaderTodayRpc,
  useFieldopsRiderTodayRpc,
  useFieldopsSupervisorQueueRpc,
  useFieldopsSetActiveRoleMutation,
  useFieldopsProfileRpc,
  useFieldopsRecordCleaningCheckMutation,
  useFieldopsSubmitKycDocMutation,
  useFieldopsSubmitKycVehicleMutation,
  useFieldopsSubmitVehiclePhotosMutation,
  useFieldopsTripsRpc,
  useFieldopsWalletRpc,
  useFieldopsOnboardingReadbackRpc,
  useFieldopsPassPreShiftGateMutation,
  fieldopsPolicyScope,
  useFieldopsPolicy,
  useMobileV2OutboxDrainer,
  useMobileV2Rpc,
  normalizeMobileV2Role,
  newIdempotencyKey,
  buildNeutralFieldopsLoaderTodayEnvelope,
  MOBILE_V2_EMPTY_RIDER_TODAY,
  type MobileV2CashDropEnvelope,
  type MobileV2LookupEnvelope,
  type MobileV2ReturnsEnvelope,
  type MobileV2RiderTodayEnvelope,
  type MobileV2SortationEnvelope,
  type MobileV2SupervisorQueueEnvelope,
  type MobileV2EorEnvelope,
  type MobileV2WalletEnvelope,
  type MobileV2ProfileEnvelope,
  type MobileV2DamageHoldReadback,
  type MobileV2IncidentReadback,
  type MobileV2OnboardingCleaningReadback,
  type MobileV2OnboardingPreShiftReadback,
  type MobileV2OnboardingVehiclePhotosReadback,
  type MobileV2OutboxDrainBundle,
  type MobileV2OutboxDrainResult,
  type MobileV2ReadSyncPolicy,
  type MobileV2Role,
  type MobileV2AttestRpc,
  withMobileV2Attestation,
} from "./mobile-v2-rpc-hooks";
import {
  MOBILE_V2_PREVIEW_CONNECTIVITY,
  MOBILE_V2_UNKNOWN_CONNECTIVITY,
  buildMobileV2Connectivity,
  projectMobileV2OutboxEntries,
  projectMobileV2SyncQueueEntries,
  type MobileV2Connectivity,
  type MobileV2RawOutboxSyncEntry,
} from "./mobile-v2-connectivity";

import type { KeyValueStore } from "@masarx/mobile-core";
import {
  createPendingEvidence,
  drainPendingEvidence,
  encodeEvidenceBytes,
  type EvidenceScope,
  type EvidenceTransport,
  type PendingEvidence,
} from "./mobile-pending-evidence";
import {
  MobileV2IncidentSheet,
  resolveMobileV2IncidentTypesState,
  type MobileV2IncidentType,
} from "./mobile-v2-sheet-incident";
import { MobileV2IncidentCameraCapture } from "./mobile-v2-incident-camera";
import {
  MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS,
  resolveMobileV2IncidentCacheStore,
  submitMobileV2RouteStopIncident,
  uploadAndRegisterMobileV2IncidentPhoto,
  type MobileV2IncidentEvidenceArtifact,
  type MobileV2IncidentPhotoCapture,
} from "./mobile-v2-incident-evidence";
import {
  createMobileV2IncidentOutboxObserver,
  readOrganizationIdFromCompletionScope,
  useMobileV2StopIncidentController,
} from "./mobile-v2-stop-incident-hook";
import {
  MobileV2DamageHoldSheet,
  type MobileV2DamageHoldPhotoCapture,
} from "./mobile-v2-sheet-damage-hold";
import {
  copyMobileV2Text,
  openMobileV2Call,
  openMobileV2Maps,
  openMobileV2Url,
  openMobileV2WhatsApp,
  shareMobileV2Text,
  type MobileV2IntentResult,
} from "./mobile-v2-intents";
import { buildMobileV2MapsUrlFromCoords, composeMobileV2AddressText } from "./mobile-v2-intent-helpers";
import { MobileV2RunAssignmentCard } from "./mobile-v2-run-assignment";
import { MobileV2StopReassignSheet, useMobileV2ReassignCandidates } from "./mobile-v2-stop-reassign";
import { MobileV2MissingRecordView } from "./mobile-v2-missing-record-view";
import {
  isMobileV2CustomRouteView,
  mobileV2RouteViewDiffers,
  useMobileV2RouteSavedViews,
  type MobileV2RouteViewSettings,
} from "./mobile-v2-route-saved-views";
import {
  createFieldOpsTimeFormatter,
  formatFieldOpsDay,
  formatFieldOpsSubmittedTime,
  formatFieldOpsList,
  formatFieldOpsRoleSwitched,
  formatFieldOpsTemplate,
  getStrings,
  hubPickupCodeErrorMessage,
  resolveFieldOpsTextDirection,
  resolveFieldOpsWorkRoleLabel,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { mobileV2RouteLoadScanFailureMessage } from "./mobile-route-load-refusal";
import {
  createFieldOpsScanLookup,
  createFieldOpsScanPipeline,
} from "./mobile-scan-pipeline";

import { resolveRuntimeMobilePlatform } from "./mobile-shell-platform";
import type { MobileScanEntryMode } from "./mobile-shell-scan-input";
import { useMobileV2ScanPolicyControls } from "./mobile-v2-scan-policy-feedback";
import {
  buildMobileV2StopParcelScanArgs,
  MOBILE_V2_STOP_SCAN_REASON_CATEGORY,
  mobileV2PickupScanTask,
  parseMobileV2ScanPolicy,
  readMobileV2StopScanReasonCodes,
  resolveMobileV2StopScanReasons,
  submitMobileV2PickupParcelScan,
  submitMobileV2StopParcelScan,
} from "./mobile-v2-stop-parcel-scan";
import {
  MobileV2StopParcelScanSheet,
  type MobileV2StopParcelScanStatus,
} from "./mobile-v2-stop-parcel-scan-sheet";

// PREVIEW/DEV FIXTURES — single import line is the production cutover
// gate. Delete `./fixtures/` (and this import) to force the preview to
// run on live RPC data only. See apps/fieldops/src/fixtures/README.md.
import {
  MOBILE_V2_PREVIEW_CAPS,
  MOBILE_V2_PREVIEW_CASH_DROP,
  MOBILE_V2_PREVIEW_COD_LEDGER,
  MOBILE_V2_PREVIEW_CLEANING,
  MOBILE_V2_PREVIEW_EOR,
  MOBILE_V2_PREVIEW_HUB_PICKUP,
  MOBILE_V2_PREVIEW_INCIDENT_TYPES,
  MOBILE_V2_PREVIEW_KYC_VEHICLE,
  MOBILE_V2_PREVIEW_LOADER_SCANS,
  MOBILE_V2_PREVIEW_LOADER_TODAY,
  MOBILE_V2_PREVIEW_LOOKUP_RECORDS,
  MOBILE_V2_PREVIEW_MORE_OUTBOX,
  MOBILE_V2_PREVIEW_NAV,
  MOBILE_V2_PREVIEW_PICKUPS,
  MOBILE_V2_PREVIEW_PRE_SHIFT,
  MOBILE_V2_PREVIEW_RETURNS,
  MOBILE_V2_PREVIEW_RIDER_TODAY,
  MOBILE_V2_PREVIEW_ROLES,
  buildMobileV2PreviewRoute,
  MOBILE_V2_PREVIEW_ROUTE,
  MOBILE_V2_PREVIEW_RESCHEDULE_WINDOWS,
  MOBILE_V2_PREVIEW_SETTLEMENTS,
  MOBILE_V2_PREVIEW_SUPERVISOR_QUEUE,
  MOBILE_V2_PREVIEW_SORTATION_BAYS,
  MOBILE_V2_PREVIEW_SORTATION_RECENT,
  MOBILE_V2_PREVIEW_SORTATION_STATS,
  MOBILE_V2_PREVIEW_STOP,
  MOBILE_V2_PREVIEW_STOP_PARCELS,
  MOBILE_V2_PREVIEW_STOP_PROOF,
  MOBILE_V2_PREVIEW_SYNC_QUEUE,
  MOBILE_V2_PREVIEW_TASKS,
  buildMobileV2PreviewToday,
  MOBILE_V2_PREVIEW_REASSIGN_CANDIDATES,
  MOBILE_V2_PREVIEW_TRIPS,
  MOBILE_V2_PREVIEW_USER as MOBILE_V2_PREVIEW_PROFILE,
  MOBILE_V2_PREVIEW_WALLET,
  buildMobileV2PreviewHold,
  buildMobileV2PreviewLookupRecent,
} from "./fixtures";

const Text = createFieldOpsText(NativeText);

// Sample navigation payload for the preview shell.
// The authenticated V2 shell reads navigation from api.ui_navigation_v1 with p_app set to "mobile".

// Local aliases for fixture exports — keeps the rest of the file readable
// without the long MOBILE_V2_PREVIEW_* identifiers. Delete this block on
// production cutover (with the ./fixtures import above).
const SAMPLE_NAV = MOBILE_V2_PREVIEW_NAV;
const SAMPLE_CAPS = MOBILE_V2_PREVIEW_CAPS;
const SAMPLE_ROLES = MOBILE_V2_PREVIEW_ROLES as ReadonlyArray<MobileV2Role>;
const SAMPLE_TASKS = MOBILE_V2_PREVIEW_TASKS;
const SAMPLE_STOP = MOBILE_V2_PREVIEW_STOP;
const EMPTY_MOBILE_V2_NAVIGATION: ReadonlyArray<MobileV2NavigationSection> = Object.freeze([]);
const EMPTY_MOBILE_V2_POD_ARTIFACTS: ReadonlyArray<MobileV2PodCapturedArtifact> = Object.freeze([]);
const EMPTY_MOBILE_V2_COD_LEDGER_STOPS: ReadonlyArray<MobileV2CodLedgerStop> = Object.freeze([]);
// #600: what a live screen holds while a read is loading or failed. The
// list-state wrappers show the loading or error state over it; fixtures
// reach screens only through the read hooks in showcase mode.
const EMPTY_MOBILE_V2_TASKS: ReadonlyArray<MobileV2Task> = Object.freeze([]);
const EMPTY_MOBILE_V2_ROUTE_ROWS: ReadonlyArray<MobileV2RouteStop> = Object.freeze([]);
const EMPTY_MOBILE_V2_INCIDENT_TYPES: ReadonlyArray<MobileV2IncidentType> = Object.freeze([]);
const EMPTY_MOBILE_V2_OUTBOX: ReadonlyArray<MobileV2MoreOutboxEntry> = Object.freeze([]);
const EMPTY_MOBILE_V2_SYNC_QUEUE: ReadonlyArray<MobileV2SyncEntry> = Object.freeze([]);
// Name and badge are empty, never the showcase identity.
const EMPTY_MOBILE_V2_PROFILE: MobileV2ProfileEnvelope = Object.freeze({ name: "", badge: "" });
const EMPTY_MOBILE_V2_PICKUPS: ReadonlyArray<MobileV2Pickup> = Object.freeze([]);
const EMPTY_MOBILE_V2_TRIPS: ReadonlyArray<MobileV2Trip> = Object.freeze([]);
const EMPTY_MOBILE_V2_WALLET: MobileV2WalletEnvelope = Object.freeze({
  wallet: Object.freeze({ balanceSar: 0, weekToDateSar: 0, postsToBankLabel: "" }),
  week: Object.freeze([]),
  breakdown: Object.freeze([]),
  latestWithdrawal: null,
});
const EMPTY_MOBILE_V2_CASH_DROP: MobileV2CashDropEnvelope = Object.freeze({
  expectedSar: 0,
  safeLocation: "",
  lastDrop: null,
});
const EMPTY_MOBILE_V2_EOR: MobileV2EorEnvelope = Object.freeze({
  summary: Object.freeze({ delivered: 0, total: 0, failed: 0 }),
  checklist: Object.freeze([]),
  performanceNote: null,
  routeLabel: "",
  recon: null,
  lastRecon: null,
});
const EMPTY_MOBILE_V2_SORTATION: MobileV2SortationEnvelope = Object.freeze({
  bays: Object.freeze([]),
  recent: Object.freeze([]),
  inductedThisSession: 0,
  throughputPerHour: 0,
  minutesElapsed: 0,
});
const EMPTY_MOBILE_V2_LOOKUP: MobileV2LookupEnvelope = Object.freeze({
  records: Object.freeze([]),
  recent: Object.freeze([]),
});
const EMPTY_MOBILE_V2_RETURNS: MobileV2ReturnsEnvelope = Object.freeze({
  failed: Object.freeze([]),
  returned: Object.freeze([]),
  codCollected: 0,
});
const EMPTY_MOBILE_V2_HUB_PICKUP: ReadonlyArray<MobileV2HubPickupQueueItem> = Object.freeze([]);
const EMPTY_MOBILE_V2_HOLD: ReadonlyArray<MobileV2HoldItem> = Object.freeze([]);
// #600: no fixture data.
const EMPTY_MOBILE_V2_RIDER_TODAY: MobileV2RiderTodayEnvelope = MOBILE_V2_EMPTY_RIDER_TODAY;
const EMPTY_MOBILE_V2_SUPERVISOR_QUEUE: MobileV2SupervisorQueueEnvelope = Object.freeze({
  supervisorName: "",
  queue: Object.freeze([]),
  activeId: "",
  canDecide: false,
});
const MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET = "fieldops-evidence";

function queuedProofStatus(error: unknown): "deferred" | "queued" | null {
  if (!isMobileV2WriteQueued(error)) return null;
  return isDeferredFieldOpsProof(error, "submit_fieldops_proof_v1") ? "deferred" : "queued";
}

function isMobileV2VehicleAngleId(value: string): value is MobileV2VehicleAngleId {
  return value === "front" || value === "rear" || value === "left" || value === "right";
}

function resolveMobileV2ArtifactId(raw: unknown): string | null {
  const rows = Array.isArray(raw) ? raw : raw !== null ? [raw] : [];
  return rows
    .map((row) => (row !== null && typeof row === "object" ? (row as Record<string, unknown>).artifact_id : null))
    .find((value): value is string => typeof value === "string" && value.trim() !== "") ?? null;
}

/**
 * Position for a proof photo. Uses a location permission the driver already
 * granted and never prompts; a missing position must not block the proof.
 */
async function readGrantedPhotoLocation(): Promise<MobileV2PodArtifactLocation | null> {
  try {
    const permission = await Location.getForegroundPermissionsAsync();
    if (permission.status !== "granted") return null;
    const position = await resolveMobileV2RouteMapPosition({
      getCurrentPosition: () => Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      getLastKnownPosition: () => Location.getLastKnownPositionAsync(MOBILE_V2_ROUTE_MAP_LAST_KNOWN_POSITION_OPTIONS),
      currentTimeoutMs: 3_000,
    });
    const lat = normalizeMobileV2LocationNumber(position.coords.latitude);
    const lng = normalizeMobileV2LocationNumber(position.coords.longitude);
    if (lat === null || lng === null) return null;
    return { lat, lng, accuracy_m: normalizeMobileV2LocationAccuracy(position.coords.accuracy) };
  } catch {
    return null;
  }
}

function buildMobileV2CodLedgerStops(
  rows: ReadonlyArray<MobileV2RouteStop>,
): ReadonlyArray<MobileV2CodLedgerStop> {
  const stops = rows
    .filter((row) => row.cod > 0)
    .map((row) =>
      Object.freeze({
        id: row.id.startsWith("stop:") ? row.id.slice("stop:".length) : row.id,
        seq: row.seq,
        customer: row.customer,
        amount: row.cod,
        currency: row.codCurrency ?? null,
        state: row.status === "done" ? "paid" : "pending",
      } satisfies MobileV2CodLedgerStop),
    );
  return Object.freeze(stops);
}

interface PreviewBodyProps {
  readonly timeZone: string | null;
  /**
   * Connectivity snapshot for the shell's "online · N queued" indicator.
   * Engineering audit B3 (BLOCKER): when omitted the body falls back to
   * the fixed design-rehearsal value (`MOBILE_V2_PREVIEW_CONNECTIVITY`)
   * so the `?v2=preview` showcase keeps a deterministic offline state
   * and visual baselines do not churn. `MobileV2NativeShell` always
   * passes a REAL snapshot (device network + live outbox depth).
   */
  readonly connectivity?: MobileV2Connectivity;
  /**
   * Recent outbox entries surfaced on the More screen. Omitted by the
   * `?v2=preview` showcase (it uses `MOBILE_V2_PREVIEW_MORE_OUTBOX`);
   * `MobileV2NativeShell` passes the live outbox entries.
   */
  readonly outboxEntries?: ReadonlyArray<MobileV2MoreOutboxEntry>;
  /**
   * Full Sync Queue rows rendered by the `mobile-outbox` route. The
   * showcase uses the design fixture; the native shell projects live
   * outbox rows from the canonical local outbox.
   */
  readonly syncQueueEntries?: ReadonlyArray<MobileV2SyncEntry>;
  readonly lastSyncMs?: number | null;
  /**
   * Real session sign-out. Omitted by the showcase (sign-out is a
   * preview no-op there); `MobileV2NativeShell` passes a handler that
   * runs the FieldOps sign-out lifecycle and rejects while still signed in.
   */
  readonly onSignOut?: () => void | Promise<void>;
  /**
   * Real manual outbox drain. `MobileV2NativeShell` passes a handler
   * that replays queued mutations through the live supabase client;
   * the `?v2=preview` showcase omits it (no live outbox) so the sync
   * action stays a preview no-op toast.
   */
  readonly onManualSync?: () => void | Promise<MobileV2OutboxDrainResult | void | undefined>;
  /**
   * #2200: true while the live outbox holds non-retriable ("dead") entries.
   * The showcase reads its fixture rows instead.
   */
  readonly hasDeadOutboxEntries?: boolean;
  /**
   * #2200: reports each dead entry to the server and drops the accepted ones.
   * The shell asks the driver to confirm first.
   */
  readonly onClearDeadOutbox?: () => Promise<{ readonly retained: number }>;
  /**
   * Real driver shift state/action for the native shell. Omitted by the
   * showcase so preview remains visual-only.
   */
  readonly driverShift?: MobileV2DriverShiftPanel;
  /**
   * Native shell role state. The showcase omits this and keeps the sample
   * role switcher, while production wires it to auth_get/set_active_role_v1.
   */
  readonly activeRole?: MobileV2Role;
  readonly onActiveRoleChange?: (role: MobileV2Role) => void;
  readonly onActiveRoleResolved?: (resolved: boolean) => void;
  /** The driver has just allowed notifications, so this phone can register for them. */
  readonly onNotificationsAllowed?: () => void;
  /**
   * Native device registration id. The showcase omits this; production
   * Mobile V2 passes the persisted device id so route-map location pings
   * can be recorded through record_location_ping_v1.
   */
  readonly deviceId?: string | null;
  /** Persistent key-value store backing actor-scoped stop incident receipts (#991). */
  readonly incidentCacheStore?: KeyValueStore | null;
  /** Tenant display name shown in the production driver context header (#3006). */
  readonly tenantName?: string | null;
  /** Optional tenant brand override for the production driver context header (#3006). */
  readonly brandName?: string | null;
  /** Allow-listed policy notice code from mobile_shell_policy (#3006). */
  readonly policyNoticeCode?: MobileV2PolicyNoticeCode | null;
}

function PreviewBody(props: PreviewBodyProps): React.ReactElement {
  const ctx = useMobileV2Theme();
  // The language picks the catalog; digits follow the full display locale (ctx.locale).
  const localeCode = resolveLocaleCode(ctx.locale);
  const strings = getStrings(localeCode);
  const { aligned } = resolveFieldOpsTextDirection(ctx.locale);
  const clock = React.useMemo(
    () => createFieldOpsTimeFormatter(ctx.locale, props.timeZone),
    [ctx.locale, props.timeZone],
  );
  const mobileRpc = useMobileV2Rpc();
  // `?v2=preview` showcase runs with a null supabase client; the native
  // shell runs with a live one. Used to keep optimistic showcase paths
  // from fabricating a success in the production shell.
  const isShowcase = mobileRpc.supabase === null;
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [activeTabId, setActiveTabId] = React.useState("mobile-tasks");
  const accountNav = useMobileV2AccountNav(activeTabId, setActiveTabId);
  const [, startTabTransition] = React.useTransition();
  const [activeRole, setActiveRole] = React.useState<MobileV2Role>(
    props.activeRole ?? mobileRpc.activeRole,
  );
  const [toast, setToast] = React.useState<ToastDescriptor | null>(null);
  const [routeIntentReadback, setRouteIntentReadback] =
    React.useState<MobileUiEventLogResult | null>(null);
  const latestSuccessfulMutationAtValues = useMutationState({
    filters: { status: "success" },
    select: (mutation) => mutation.state.submittedAt,
  });
  const latestPendingMutationAtValues = useMutationState({
    filters: { status: "pending" },
    select: (mutation) => mutation.state.submittedAt,
  });
  const latestRelevantMutationAt = React.useMemo(() => {
    const timestamps = [
      ...latestSuccessfulMutationAtValues,
      ...latestPendingMutationAtValues,
    ].filter((value): value is number => Number.isFinite(value) && value > 0);
    return Math.max(0, ...timestamps);
  }, [latestPendingMutationAtValues, latestSuccessfulMutationAtValues]);
  const activeRoleQuery = useFieldopsActiveRoleRpc();
  const setActiveRoleMutation = useFieldopsSetActiveRoleMutation();
  const activeRoleEnvelope = activeRoleQuery.data;
  const handleExternalActiveRoleChange = props.onActiveRoleChange;
  const handleExternalActiveRoleResolved = props.onActiveRoleResolved;
  const activeRoleQuerySettled =
    isShowcase ||
    activeRoleQuery.isPlaceholderData === false ||
    activeRoleQuery.isError ||
    activeRoleQuery.fetchStatus === "paused";
  React.useEffect(() => {
    const nextRole = isShowcase
      ? props.activeRole ?? mobileRpc.activeRole
      : activeRoleEnvelope?.activeRole ?? props.activeRole ?? mobileRpc.activeRole;
    setActiveRole(nextRole);
    if (props.activeRole !== nextRole) {
      handleExternalActiveRoleChange?.(nextRole);
    }
    if (activeRoleQuerySettled) {
      handleExternalActiveRoleResolved?.(true);
    }
  }, [
    activeRoleEnvelope?.activeRole,
    activeRoleQuerySettled,
    handleExternalActiveRoleChange,
    handleExternalActiveRoleResolved,
    isShowcase,
    mobileRpc.activeRole,
    props.activeRole,
  ]);
  // I1 fix: drawer / tabs are config-driven from ui_navigation.apps.mobile
  // (the SSOT per AGENTS.md). SAMPLE_NAV is preview-only; production
  // fails closed on backend nav errors or malformed payloads.
  const navigationFallback = isShowcase ? SAMPLE_NAV : EMPTY_MOBILE_V2_NAVIGATION;
  const navigationRpc = useFieldopsNavigationRpc({ fallback: navigationFallback });
  const navigationLocale = resolveLocaleCode(ctx.locale);
  const resolvedNav = React.useMemo(
    () => localizeMobileV2Navigation(navigationRpc.data ?? navigationFallback, navigationLocale),
    [navigationRpc.data, navigationFallback, navigationLocale],
  );
  // F5 fix: capabilities that gate the drawer + bottom tabs are derived
  // from the resolved `ui_navigation` payload (the canonical access
  // surface) - `collectMobileV2Capabilities` unions every item's
  // `capability`. The PREVIEW/DEV fixture (`SAMPLE_CAPS`) is engaged only
  // when running the `?v2=preview` showcase (supabase === null), never in
  // the production native shell.
  const capabilities = React.useMemo<ReadonlyArray<string>>(
    () => (isShowcase ? SAMPLE_CAPS : collectMobileV2Capabilities(resolvedNav)),
    [isShowcase, resolvedNav],
  );
  const visibleSections = React.useMemo(
    () => filterMobileV2Navigation(resolvedNav, { activeRole, capabilities }),
    [activeRole, resolvedNav, capabilities],
  );
  const visibleCapabilities = React.useMemo<ReadonlyArray<string>>(
    () => (isShowcase ? SAMPLE_CAPS : collectMobileV2Capabilities(visibleSections)),
    [isShowcase, visibleSections],
  );
  const activeRoleSettled = isShowcase || mobileRpc.activeRoleResolved !== false;
  const roleIsDriver = activeRoleSettled && activeRole === "driver";
  const roleIsLoader = activeRoleSettled && activeRole === "loader";
  const roleIsRider = activeRoleSettled && activeRole === "rider";
  const roleIsSupervisor = activeRoleSettled && activeRole === "supervisor";
  const canRequestReassignment = isShowcase || (
    roleIsDriver && (
      hasMobileV2Capability(visibleCapabilities, "route_stops.request_reassignment")
      || hasMobileV2Capability(visibleCapabilities, "routes.write")
    )
  );
  const availableRoles = React.useMemo<ReadonlyArray<MobileV2Role>>(() => {
    if (isShowcase) return SAMPLE_ROLES;
    const assignedRoles = activeRoleEnvelope?.assignedRoles ?? [];
    if (assignedRoles.length > 0) return assignedRoles;
    return Object.freeze([activeRole]);
  }, [activeRole, activeRoleEnvelope?.assignedRoles, isShowcase]);
  const visibleNavigationItems = React.useMemo(
    () => visibleSections.flatMap((section) => section.items),
    [visibleSections],
  );
  const visibleRoutingItems = React.useMemo(
    () =>
      visibleNavigationItems.map((item) => ({
        id: resolveMobileV2NavigationTargetId(item),
        defaultHome: item.defaultHome,
      })),
    [visibleNavigationItems],
  );
  const walletAccessEnabled = isShowcase || hasMobileV2Capability(visibleCapabilities, "wallet.read");
  const cashDropAccessEnabled = isShowcase || hasMobileV2Capability(visibleCapabilities, "cash_drop.write");
  const registeredDeviceId = normalizeMobileV2DeviceId(props.deviceId);
  // B3 fix: connectivity is REAL in the native shell (props.connectivity
  // wired from device network + outbox) and a fixed design-rehearsal
  // value in the `?v2=preview` showcase (no props → preview fallback).
  // #600: a live caller that passes no device state shows it as unknown
  // (fail-closed offline, nothing queued), never the showcase rehearsal.
  const deviceStateUnknown = !isShowcase && (props.connectivity === undefined || props.outboxEntries === undefined);
  const connectivity = props.connectivity
    ?? (isShowcase ? MOBILE_V2_PREVIEW_CONNECTIVITY : MOBILE_V2_UNKNOWN_CONNECTIVITY);
  const online = connectivity.online;
  const queueCount = connectivity.queueCount;
  // #2200: the showcase fixtures mark their dead entries "failed"; a showcase
  // "Clear dead" hides them, as the native shell's store clear removes them.
  const [showcaseDeadCleared, setShowcaseDeadCleared] = React.useState(false);
  const shownOutboxEntries = props.outboxEntries ?? (isShowcase ? MOBILE_V2_PREVIEW_MORE_OUTBOX : EMPTY_MOBILE_V2_OUTBOX);
  const outboxEntries = isShowcase && showcaseDeadCleared
    ? shownOutboxEntries.filter((entry) => entry.status !== "failed")
    : shownOutboxEntries;
  const shownSyncQueueEntries = props.syncQueueEntries
    ?? (isShowcase ? MOBILE_V2_PREVIEW_SYNC_QUEUE.queue : EMPTY_MOBILE_V2_SYNC_QUEUE);
  const syncQueueEntries = isShowcase && showcaseDeadCleared
    ? shownSyncQueueEntries.filter((entry) => entry.status !== "failed")
    : shownSyncQueueEntries;
  const hasDeadOutboxEntries = isShowcase
    ? outboxEntries.some((entry) => entry.status === "failed")
    : props.hasDeadOutboxEntries === true && props.onClearDeadOutbox !== undefined;
  const syncQueueConnectivity: MobileV2SyncConnectivity = connectivity.syncing
    ? "syncing"
    : online
      ? "online"
      : "offline";
  // Incident report sheet — controlled host state (B1 fix: the
  // "Report incident" action now opens the real MobileV2IncidentSheet
  // instead of a toast stub).
  const [incidentSheetOpen, setIncidentSheetOpen] = React.useState(false);
  const [incidentTypeId, setIncidentTypeId] = React.useState<string | null>(null);
  const [incidentPhoto, setIncidentPhoto] = React.useState(false);
  const [incidentStatement, setIncidentStatement] = React.useState("");
  // Stop id the incident is being filed against (set when the report is
  // opened from a stop / trip context; null for a standalone report).
  const [incidentStopId, setIncidentStopId] = React.useState<string | null>(null);
  const [incidentEvidenceArtifacts, setIncidentEvidenceArtifacts] =
    React.useState<ReadonlyArray<MobileV2IncidentEvidenceArtifact>>([]);
  const [incidentCaptureBusy, setIncidentCaptureBusy] = React.useState(false);
  const [incidentCaptureError, setIncidentCaptureError] = React.useState<string | null>(null);
  const [damageHoldSheetOpen, setDamageHoldSheetOpen] = React.useState(false);
  const [damageHoldParcelId, setDamageHoldParcelId] = React.useState<string | null>(null);
  // #1718: the parcel the driver tapped, keyed to its stop so a pick never carries to another stop.
  const [stopParcelSelection, setStopParcelSelection] = React.useState<MobileV2StopParcelSelection | null>(null);
  const [damageHoldParcelLabel, setDamageHoldParcelLabel] = React.useState<string | null>(null);
  const [damageHoldSeverityId, setDamageHoldSeverityId] = React.useState<string | null>(null);
  const [damageHoldNote, setDamageHoldNote] = React.useState("");
  const [damageHoldPhotoArtifact, setDamageHoldPhotoArtifact] =
    React.useState<MobileV2PodCapturedArtifact | null>(null);
  const [damageHoldCaptureBusy, setDamageHoldCaptureBusy] = React.useState(false);
  const [damageHoldReadbackPending, setDamageHoldReadbackPending] = React.useState(false);
  const [damageHoldReadbackError, setDamageHoldReadbackError] = React.useState<string | null>(null);
  const [damageHoldVerifiedReadback, setDamageHoldVerifiedReadback] =
    React.useState<MobileV2DamageHoldReadback | null>(null);
  const [rescheduleSheetOpen, setRescheduleSheetOpen] = React.useState(false);
  const [rescheduleWindowId, setRescheduleWindowId] = React.useState<string | null>(null);
  const [rescheduleNote, setRescheduleNote] = React.useState("");
  const [rescheduleReadbackPending, setRescheduleReadbackPending] = React.useState(false);
  const [rescheduleReadbackError, setRescheduleReadbackError] = React.useState<string | null>(null);
  const [rescheduleVerifiedReadback, setRescheduleVerifiedReadback] =
    React.useState<MobileV2RescheduleReadback | null>(null);
  const [tasksQuery, setTasksQuery] = React.useState("");
  const [podFailSheetOpen, setPodFailSheetOpen] = React.useState(false);
  const [loaderMode, setLoaderMode] = React.useState<MobileV2LoaderScanMode>(
    MOBILE_V2_LOADER_DEFAULT_POLICY.defaultMode,
  );
  const [pickedLoaderAction, setLoaderActionKey] = React.useState<string | null>(null);
  const scanOriginTabId = useMobileV2ScanOriginTab(activeTabId);
  const drivingLock = useMobileV2DrivingLock(activeRole);
  const [pickupsQuery, setPickupsQuery] = React.useState("");
  const [pickupsTab, setPickupsTab] = React.useState<MobileV2PickupsTab>("pending");
  const [activePickupId, setActivePickupId] = React.useState<string | null>(null);
  // The live Tasks read uses the signed-in role and assignment. The fallback
  // is for preview sessions without a connected client.
  const tasksRpc = useFieldopsTasksRpc({
    fallback: SAMPLE_TASKS,
    enabled: isShowcase || roleIsDriver || roleIsRider,
    query: { staleTime: MOBILE_V2_TAB_FLOW_REFETCH_STALE_MS },
  });
  // Memoized so the derived task-view memos below keep a stable
  // dependency identity (a fresh object literal every render would
  // re-run the filter/sort/group pipeline on every render).
  const tasksRpcState: MobileV2TasksDataState = React.useMemo(
    () =>
      tasksRpc.isLoading
        ? { kind: "loading" }
        : tasksRpc.isError
          ? {
              kind: "error",
              message: strings.tasksScreen.loadError,
              onRetry: () => {
                void tasksRpc.refetch();
              },
            }
          : { kind: "ready", tasks: tasksRpc.data ?? EMPTY_MOBILE_V2_TASKS },
    [tasksRpc.isLoading, tasksRpc.isError, tasksRpc.error, tasksRpc.data, tasksRpc.refetch, strings.tasksScreen.loadError],
  );
  const [tripsTab, setTripsTab] = React.useState<MobileV2TripsTab>("all");
  // Active stop identity is declared before the Route RPC so readback can pin
  // the visible route run even after this stop becomes terminal.
  // #600: live mode starts with no stop; only the showcase opens the demo stop.
  const [activeStopId, setActiveStopId] = React.useState<string>(isShowcase ? SAMPLE_STOP.id : "");
  const podEvidence = React.useMemo(
    () => props.incidentCacheStore === undefined || props.incidentCacheStore === null
      ? null
      : createPendingEvidence(props.incidentCacheStore),
    [props.incidentCacheStore],
  );
  const podEvidenceScope = React.useMemo<EvidenceScope | null>(() => {
    const organizationId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id");
    const actorId = readMobileV2PolicyContextId(mobileRpc.policyContext, "user_id");
    if (organizationId === null || actorId === null || !isMobileV2PersistedUuid(activeStopId)) return null;
    return {
      organizationId,
      actorId,
      subjectId: activeStopId,
      commandKey: "artifact_capture",
      bucket: MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET,
      registrationRpc: "register_mobile_artifact_v1",
      storagePathPrefix: `${organizationId}/pod/${activeStopId}/`,
    };
  }, [activeStopId, mobileRpc.policyContext]);
  const activeStopTaskId = isMobileV2PersistedUuid(activeStopId)
    ? `stop:${activeStopId}`
    : activeStopId;
  // Live rows come from the resolver. The showcase projects synthetic instants through the same clock.
  const routeLocale = ctx.locale;
  const routeFallback = React.useMemo(() => {
    const route = buildMobileV2PreviewRoute(routeLocale, props.timeZone);
    return {
      rows: route.rows,
      totalStops: route.totalStops,
      routeId: route.mapRouteId,
      routeRunId: null,
      manifestSummary: null,
      today: buildMobileV2PreviewToday(routeLocale, props.timeZone),
    };
  }, [routeLocale, props.timeZone]);
  const routeRpc = useFieldopsRouteRpc({
    locale: routeLocale,
    timeZone: props.timeZone,
    fallback: routeFallback,
    preferredTaskId: isMobileV2PersistedUuid(activeStopId) ? activeStopTaskId : null,
    enabled: isShowcase || roleIsDriver || roleIsRider,
    query: { staleTime: MOBILE_V2_TAB_FLOW_REFETCH_STALE_MS },
  });
  // #600: the route hook confines the fixture route to showcase mode; a
  // live read that has not settled shows no stops.
  const routeRows = routeRpc.data?.rows ?? EMPTY_MOBILE_V2_ROUTE_ROWS;
  const routeTotalStops = routeRpc.data?.totalStops ?? 0;
  const routeManifestSummary: MobileV2RouteManifestSummary | null =
    routeRpc.data?.manifestSummary ?? null;
  const assignmentAnswer = routeManifestSummary?.assignmentAnswer;
  const assignmentEntry = assignmentAnswer === undefined ? null : (
    <MobileV2RunAssignmentCard
      key={assignmentAnswer.routeRunId}
      theme={ctx.theme}
      locale={ctx.locale}
      assignment={assignmentAnswer}
      onToast={(message, kind) => setToast({ id: `assignment-${Date.now()}`, message, kind })}
    />
  );
  const previousResolverFocusRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const previousTabId = previousResolverFocusRef.current;
    previousResolverFocusRef.current = activeTabId;
    if (activeTabId !== "mobile-tasks" && activeTabId !== "mobile-route") {
      return;
    }
    if (previousTabId === activeTabId) {
      return;
    }
    if (activeTabId === "mobile-tasks") {
      if (
        shouldRefetchMobileV2TabOnFocus({
          dataUpdatedAt: tasksRpc.dataUpdatedAt,
          lastRelevantMutationAt: latestRelevantMutationAt,
          now: Date.now(),
        })
      ) {
        void tasksRpc.refetch();
      }
      return;
    }
    if (
      shouldRefetchMobileV2TabOnFocus({
        dataUpdatedAt: routeRpc.dataUpdatedAt,
        lastRelevantMutationAt: latestRelevantMutationAt,
        now: Date.now(),
      })
    ) {
      void routeRpc.refetch();
    }
  }, [
    activeTabId,
    latestRelevantMutationAt,
    routeRpc.dataUpdatedAt,
    routeRpc.refetch,
    tasksRpc.dataUpdatedAt,
    tasksRpc.refetch,
  ]);
  // E2 fix: the Live-route map screen now derives its data from the
  // resolver-driven route stops (projectMobileV2RouteMap) instead of the
  // PREVIEW/DEV route fixture. With no run id (no active route, or the
  // read has not settled) the route label is empty (#600).
  const routeMapView = React.useMemo(
    () =>
      projectMobileV2RouteMap(
        routeRows,
        routeRpc.data?.routeId ?? "",
      ),
    [routeRows, routeRpc.data?.routeId],
  );
  const [routeSearch, setRouteSearch] = React.useState("");
  // #600: live mode follows the driver's display-density preference until they toggle.
  const [routeDensity, toggleRouteDensity] = useMobileV2RouteDensity(isShowcase ? MOBILE_V2_PREVIEW_ROUTE.density : null);
  const [pickupsMapOpen, setPickupsMapOpen] = React.useState(false);
  const [tripsQuery, setTripsQuery] = React.useState("");
  const [tripSealSheet, setTripSealSheet] = React.useState<MobileV2Trip | null>(null);
  const [tripSealNo, setTripSealNo] = React.useState("");
  // ---------------------------------------------------------------------
  // F7/F8/F9 — Tasks + Route saved-view / filter / sort / group state.
  // The Tasks app-bar title is a saved-view picker (F8); the segmented
  // control's Board/Map cells are real (F7); the Filters/Group/Sort
  // chips open real sheets (F9). All views/filters resolve from the
  // design SSOT view definitions, not inline literals.
  // ---------------------------------------------------------------------
  const [tasksViewMode, setTasksViewMode] = React.useState<"list" | "board" | "map">("list");
  const [tasksActiveViewId, setTasksActiveViewId] = React.useState<string>("tv-smart");
  const tasksActiveView = React.useMemo<MobileV2TaskBoardSavedView>(
    () =>
      MOBILE_V2_TASK_DEFAULT_VIEWS.find((v) => v.id === tasksActiveViewId)
      ?? MOBILE_V2_TASK_DEFAULT_VIEWS[1]!,
    [tasksActiveViewId],
  );
  const [tasksFilters, setTasksFilters] = React.useState<MobileV2TaskFilterState>(
    MOBILE_V2_TASK_DEFAULT_VIEWS[1]!.filters,
  );
  const [tasksSortKey, setTasksSortKey] = React.useState<MobileV2TaskSortKey>("smart");
  const [tasksGroupKey, setTasksGroupKey] = React.useState<MobileV2TaskGroupKey>("urgency");
  const [tasksSheet, setTasksSheet] = React.useState<"views" | "filters" | "group" | "sort" | null>(null);
  // Route saved-view / sort / group state (design ScrRoute).
  const routeSavedViews = useMobileV2RouteSavedViews(props.incidentCacheStore ?? null);
  /** Text of the "Save view" sheet; null keeps it closed. */
  const [routeViewName, setRouteViewName] = React.useState<string | null>(null);
  const [routeActiveViewId, setRouteActiveViewId] = React.useState<string>("route");
  const routeActiveView = React.useMemo<MobileV2RouteListView>(
    () =>
      routeSavedViews.views.find((v) => v.id === routeActiveViewId)
      ?? routeSavedViews.views[0]!,
    [routeActiveViewId, routeSavedViews.views],
  );
  const [routeSortKey, setRouteSortKey] = React.useState<MobileV2RouteSortKey>("sequence");
  const [routeGroupKey, setRouteGroupKey] = React.useState<MobileV2RouteGroupKey>("none");
  const [routeCodOnly, setRouteCodOnly] = React.useState<boolean>(false);
  // U4: Fragile + Re-attempt route filters — portable because the
  // MobileV2RouteStop row type carries `fragile` / `attempts`.
  const [routeFragileOnly, setRouteFragileOnly] = React.useState<boolean>(false);
  const [routeReattemptOnly, setRouteReattemptOnly] = React.useState<boolean>(false);
  const [routeStatusFilter, setRouteStatusFilter] = React.useState<
    ReadonlyArray<string>
  >([]);
  const routeViewSettings: MobileV2RouteViewSettings = {
    statusFilter: routeStatusFilter as MobileV2RouteViewSettings["statusFilter"],
    codOnly: routeCodOnly,
    fragileOnly: routeFragileOnly,
    reattemptOnly: routeReattemptOnly,
    sort: routeSortKey,
    group: routeGroupKey,
  };
  const applyRouteView = (view: MobileV2RouteListView): void => {
    setRouteActiveViewId(view.id);
    setRouteStatusFilter(view.statusFilter);
    setRouteCodOnly(view.codOnly);
    setRouteFragileOnly(view.fragileOnly);
    setRouteReattemptOnly(view.reattemptOnly);
    setRouteSortKey(view.sort);
    setRouteGroupKey(view.group);
  };
  const [routeSheet, setRouteSheet] = React.useState<"views" | "filters" | "group" | "sort" | null>(null);
  // Route view result — applies the active saved-view's status / COD /
  // fragile / re-attempt filter + sort + group to the resolver-driven
  // stop rows.
  const routeViewResult = React.useMemo(
    () =>
      applyMobileV2RouteView(
        routeRows,
        {
          statusFilter: routeStatusFilter as ReadonlyArray<
            MobileV2RouteStop["status"]
          >,
          codOnly: routeCodOnly,
          fragileOnly: routeFragileOnly,
          reattemptOnly: routeReattemptOnly,
          sort: routeSortKey,
          group: routeGroupKey,
        },
        routeSearch,
        strings,
      ),
    [
      routeRows,
      routeStatusFilter,
      routeCodOnly,
      routeFragileOnly,
      routeReattemptOnly,
      routeSortKey,
      routeGroupKey,
      routeSearch,
      strings,
    ],
  );
  // F13 — operator-note sheet for the hold-queue destroy decision.
  const [holdNoteSheet, setHoldNoteSheet] = React.useState<{
    readonly parcel: string;
    readonly holdId: string;
  } | null>(null);
  const [holdNoteText, setHoldNoteText] = React.useState("");
  const [holdDecisionReadback, setHoldDecisionReadback] =
    React.useState<MobileV2HoldDecisionSummary | null>(null);
  const [holdDecisionReadbackPending, setHoldDecisionReadbackPending] = React.useState(false);
  const [holdDecisionReadbackError, setHoldDecisionReadbackError] =
    React.useState<string | null>(null);
  // Tasks view result — search + active-view filter + sort + group
  // (design ScrTasks deriveTasks). Feeds the screen's precomputedGroups.
  const tasksViewResult = React.useMemo(() => {
    const all = tasksRpcState.kind === "ready" ? tasksRpcState.tasks : [];
    const searched = filterMobileV2TasksByQuery(all, tasksQuery);
    const filtered = applyMobileV2TaskFilters(searched, tasksFilters);
    const sorted = applyMobileV2TaskSort(filtered, tasksSortKey);
    // U5 fix: Board columns follow the active saved-view group key
    // (design ScrTasks groups Board by `group.key`), not a hardcoded
    // "urgency". The list view already honoured the group key. When the
    // group key is "none", Board falls back to "urgency" so it still
    // renders meaningful kanban columns rather than a single column.
    const groupKey =
      tasksViewMode === "board" && tasksGroupKey === "none"
        ? "urgency"
        : tasksGroupKey;
    const groups = applyMobileV2TaskGroups(sorted, groupKey, strings).map((g) =>
      Object.freeze({
        key: g.key,
        label: g.label,
        count: g.tasks.length,
        tasks: g.tasks,
      }),
    );
    return Object.freeze({ rows: sorted, groups: Object.freeze(groups) });
  }, [tasksRpcState, tasksQuery, tasksFilters, tasksSortKey, tasksGroupKey, tasksViewMode, strings]);
  // Dynamic Area filter options resolved from the live task set.
  const tasksAreaOptions = React.useMemo(
    () =>
      collectMobileV2TaskAreas(
        tasksRpcState.kind === "ready" ? tasksRpcState.tasks : [],
      ),
    [tasksRpcState],
  );
  const tasksFilterCount = countMobileV2TaskFilters(tasksFilters);
  const routeFilterCount =
    (routeStatusFilter.length > 0 ? 1 : 0)
    + (routeCodOnly ? 1 : 0)
    + (routeFragileOnly ? 1 : 0)
    + (routeReattemptOnly ? 1 : 0);
  const tasksSubtitle = React.useMemo<string>(() => {
    const all = tasksRpcState.kind === "ready" ? tasksRpcState.tasks : [];
    return formatMobileV2ListSubtitle({
      visible: tasksViewResult.rows.length,
      total: all.length,
      noun: "taskCount",
      sort: getMobileV2TaskSortHint(tasksSortKey, strings),
      strings,
      locale: ctx.locale,
    });
  }, [tasksRpcState, tasksViewResult, tasksSortKey, strings, ctx.locale]);
  const [sortationInductedBoost, setSortationInductedBoost] = React.useState<number>(0);
  // Wave number resolved via mobile_sortation_policy in production;
  // exposed here so the subtitle can render "Cross-dock induction · Wave N".
  const sortationWaveNumber = 3;
  const [holdResolved, setHoldResolved] = React.useState<ReadonlySet<string>>(() => new Set<string>());
  const [hubPickupResolved, setHubPickupResolved] = React.useState<ReadonlySet<string>>(() => new Set<string>());
  const [pickupHandoffSheet, setPickupHandoffSheet] = React.useState<MobileV2Pickup | null>(null);
  const [pickupHandoffQuantity, setPickupHandoffQuantity] = React.useState("");
  const [pickupHandoffContactName, setPickupHandoffContactName] = React.useState("");
  const [pickupHandoffNotes, setPickupHandoffNotes] = React.useState("");
  const [pickupHandoffReceiptContext, setPickupHandoffReceiptContext] = React.useState("");
  const [pickupFailureComposerSheet, setPickupFailureComposerSheet] = React.useState<MobileV2Pickup | null>(null);
  const [pickupFailureReasonSheet, setPickupFailureReasonSheet] = React.useState<MobileV2Pickup | null>(null);
  const [pickupFailureNoteSheet, setPickupFailureNoteSheet] = React.useState<MobileV2Pickup | null>(null);
  const [pickupFailureReason, setPickupFailureReason] = React.useState(() =>
    selectMobileV2PickupFailureReason(MOBILE_V2_PICKUP_DEFAULT_FAILURE_REASONS),
  );
  const [pickupFailureNotes, setPickupFailureNotes] = React.useState("");
  const [lookupRecentExtras, setLookupRecentExtras] = React.useState<ReadonlyArray<MobileV2LookupRecent>>([]);
  const [tripStageOverrides, setTripStageOverrides] = React.useState<ReadonlyMap<string, MobileV2TripStage>>(() => new Map<string, MobileV2TripStage>());
  // The active stop id feeding useFieldopsStopDetailRpc. `onTaskPress`
  // sets it to the tapped task's real `route_stops` UUID —
  // `resolve_fieldops_tasks_v1` builds `task_id` as `'stop:' || rs.id`, so
  // the id after the `stop:` prefix IS the row UUID. The showcase keeps
  // the fixture id and shows the demo stop; live mode never does (#600).
  const stopDetailRpc = useFieldopsStopDetailRpc({
    stopId: activeStopId,
    fallback: SAMPLE_STOP,
  });
  // Parcel and proof status render only from the stop-detail read-back;
  // scans and proof change it through their commands, never screen state.
  const liveStop: MobileV2StopDetail = resolveMobileV2StopDetailForRender({
    data: stopDetailRpc.data,
    fallback: SAMPLE_STOP,
    stopId: activeStopId,
    allowPreviewFallback: isShowcase,
  });
  const [podCapturedArtifactsByStopId, setPodCapturedArtifactsByStopId] = React.useState<
    ReadonlyMap<string, ReadonlyArray<MobileV2PodCapturedArtifact>>
  >(() => new Map<string, ReadonlyArray<MobileV2PodCapturedArtifact>>());
  const activeStopLocationReadback: MobileV2StopLocationReadback | null = React.useMemo(() => {
    const routeRow = routeRows.find((row) => row.id === activeStopTaskId) ?? null;
    return buildMobileV2StopLocationReadback(routeRow, strings, ctx.locale);
  }, [routeRows, activeStopTaskId, strings, ctx.locale]);
  const activeStopTerminalState = mobileV2FindTerminalRouteStopStatus(routeRows, activeStopTaskId);
  const [podReadbackPending, setPodReadbackPending] = React.useState(false);
  const [delivered, setDelivered] = React.useState<{
    readonly stopTaskId: string;
    readonly receipt: MobileV2DeliveredReceipt;
  } | null>(null);
  const activePodCapturedArtifacts = React.useMemo(
    () => podCapturedArtifactsByStopId.get(activeStopId) ?? EMPTY_MOBILE_V2_POD_ARTIFACTS,
    [activeStopId, podCapturedArtifactsByStopId],
  );
  const rememberActivePodArtifacts = React.useCallback(
    (artifacts: ReadonlyArray<MobileV2PodCapturedArtifact>): void => {
      setPodCapturedArtifactsByStopId((current) => {
        const next = new Map(current);
        if (!isMobileV2PersistedUuid(activeStopId) || artifacts.length === 0) {
          next.delete(activeStopId);
        } else {
          next.set(activeStopId, artifacts);
        }
        return next;
      });
    },
    [activeStopId],
  );
  const clearActivePodArtifacts = React.useCallback((): void => {
    setPodCapturedArtifactsByStopId((current) => {
      if (!current.has(activeStopId)) return current;
      const next = new Map(current);
      next.delete(activeStopId);
      return next;
    });
  }, [activeStopId]);
  React.useEffect(() => {
    if (activeStopTerminalState !== null) {
      clearActivePodArtifacts();
      // While its own delivery is being confirmed, the proof screen moves on to the Delivered screen itself.
      if (!podReadbackPending && delivered === null && mobileV2ShouldReturnToStopAfterTerminalReadback(activeTabId, activeStopTerminalState)) {
        setActiveTabId("mobile-stop");
      }
    }
  }, [activeStopTerminalState, activeTabId, clearActivePodArtifacts, delivered, podReadbackPending]);
  const [sortationQuery, setSortationQuery] = React.useState("");
  const [lookupQuery, setLookupQuery] = React.useState("");
  // Fixtures loaded from ./fixtures/ — production cutover deletes that
  // directory and the import block above.
  const SAMPLE_LOOKUP_RECORDS = MOBILE_V2_PREVIEW_LOOKUP_RECORDS;
  const SAMPLE_LOOKUP_RECENT = React.useMemo(() => buildMobileV2PreviewLookupRecent(), []);
  const SAMPLE_SORTATION_BAYS = MOBILE_V2_PREVIEW_SORTATION_BAYS;
  const SAMPLE_SORTATION_RECENT = MOBILE_V2_PREVIEW_SORTATION_RECENT;
  const [activeTripId, setActiveTripId] = React.useState<string | null>(null);
  const SAMPLE_TRIPS = MOBILE_V2_PREVIEW_TRIPS;
  const SAMPLE_PICKUPS = MOBILE_V2_PREVIEW_PICKUPS;
  // E13: seed the loader recent-scans list from the fixture ONLY in the
  // `?v2=preview` showcase. In the production native shell it starts
  // empty — real entries arrive from device scans — so fixture scan rows
  // are never shown as live data nor fed into induct_fieldops_parcel_v1
  // by the Submit batch.
  const [loaderScans, setLoaderScans] = React.useState<MobileV2LoaderScanEntry[]>(
    () => (isShowcase ? ([...MOBILE_V2_PREVIEW_LOADER_SCANS] as MobileV2LoaderScanEntry[]) : []),
  );
  // Scanner-wedge events arrive faster than React can commit 200 individual
  // renders. Keep duplicate detection in memory and use functional updates so
  // every event is ordered without a disk/network operation in the hot path.
  const loaderScanIndexRef = React.useRef<Set<string>>(new Set());
  React.useEffect(() => {
    loaderScanIndexRef.current = new Set(createMobileV2LoaderScanIndex(loaderScans));
  }, [loaderScans]);
  const [activeLoaderSession, setActiveLoaderSession] = React.useState<MobileV2ActiveLoaderSession | null>(null);
  const [loaderSessionMutating, setLoaderSessionMutating] = React.useState(false);
  const [loaderSessionErrorCode, setLoaderSessionErrorCode] = React.useState<MobileV2SessionMessageCode | null>(null);

  const SAMPLE_WALLET = MOBILE_V2_PREVIEW_WALLET;

  // Phase 7 extended bindings. Each hook returns fallback when the RPC
  // is unavailable (placeholder env) so the preview still renders. In
  // production these read resolve_fieldops_*_v1 over supabase-js.
  const pickupsRpc = useFieldopsPickupsRpc({ fallback: SAMPLE_PICKUPS, enabled: isShowcase || roleIsDriver || roleIsRider });
  const livePickups = pickupsRpc.data ?? EMPTY_MOBILE_V2_PICKUPS;
  const tripsRpc = useFieldopsTripsRpc({ fallback: SAMPLE_TRIPS, enabled: isShowcase || roleIsDriver || roleIsLoader });
  const liveTrips = tripsRpc.data ?? EMPTY_MOBILE_V2_TRIPS;
  const sortationRpc = useFieldopsSortationRpc({
    enabled: isShowcase || roleIsLoader,
    fallback: {
      bays: SAMPLE_SORTATION_BAYS,
      recent: SAMPLE_SORTATION_RECENT,
      inductedThisSession: 677,
      throughputPerHour: 146,
      minutesElapsed: 278,
    },
  });
  const liveSortation = sortationRpc.data ?? EMPTY_MOBILE_V2_SORTATION;
  const lookupRpc = useFieldopsLookupRpc({
    query: lookupQuery,
    fallback: { records: SAMPLE_LOOKUP_RECORDS, recent: SAMPLE_LOOKUP_RECENT },
    enabled: isShowcase || (activeRoleSettled && !roleIsSupervisor),
  });
  const liveLookup = lookupRpc.data ?? EMPTY_MOBILE_V2_LOOKUP;
  const walletRpc = useFieldopsWalletRpc({
    fallback: SAMPLE_WALLET,
    enabled: walletAccessEnabled,
  });
  const liveWallet = walletRpc.data ?? EMPTY_MOBILE_V2_WALLET;

  const SAMPLE_RETURNS = MOBILE_V2_PREVIEW_RETURNS;
  const returnsRpc = useFieldopsReturnsRpc({ fallback: SAMPLE_RETURNS });
  // Local override state so Mark-returned actually moves items between
  // the failed and returned lists in preview (production writes go via
  // record_route_stop_rto_v1 then re-resolve).
  const [returnsOverride, setReturnsOverride] = React.useState<{
    readonly failed: ReadonlyArray<MobileV2ReturnsStop>;
    readonly returned: ReadonlyArray<MobileV2ReturnsRtoStop>;
  } | null>(null);
  const [returnsLatestReadback, setReturnsLatestReadback] =
    React.useState<MobileV2ReturnsReadback | null>(null);
  const [returningStopId, setReturningStopId] = React.useState<string | null>(null);
  const rpcReturns = returnsRpc.data ?? EMPTY_MOBILE_V2_RETURNS;
  const liveReturns = isShowcase && returnsOverride !== null
    ? { ...rpcReturns, failed: returnsOverride.failed, returned: returnsOverride.returned }
    : rpcReturns;

  const SAMPLE_HUB_PICKUP = MOBILE_V2_PREVIEW_HUB_PICKUP;
  const hubPickupRpc = useFieldopsHubPickupRpc({ fallback: SAMPLE_HUB_PICKUP });
  const liveHubPickup = hubPickupRpc.data ?? EMPTY_MOBILE_V2_HUB_PICKUP;
  const [hubPickupActiveId, setHubPickupActiveId] = React.useState<string | null>(null);
  const [hubPickupOtp, setHubPickupOtp] = React.useState("");

  const SAMPLE_HOLD = React.useMemo(() => buildMobileV2PreviewHold(), []);
  const holdRpc = useFieldopsHoldRpc({ fallback: SAMPLE_HOLD });
  const latestDamageHoldRpc = useFieldopsLatestDamageHoldRpc({
    enabled: false,
  });
  const liveHold = holdRpc.data ?? EMPTY_MOBILE_V2_HOLD;

  const activeRouteRunId = routeRpc.data?.routeRunId ?? null;
  const SAMPLE_CASH_DROP: MobileV2CashDropEnvelope = MOBILE_V2_PREVIEW_CASH_DROP;
  const cashDropRpc = useFieldopsCashDropRpc({
    fallback: SAMPLE_CASH_DROP,
    enabled: cashDropAccessEnabled,
    routeRunId: activeRouteRunId,
  });
  const liveCashDrop: MobileV2CashDropEnvelope = cashDropRpc.data ?? EMPTY_MOBILE_V2_CASH_DROP;
  const [selectedCashDropCurrency, setSelectedCashDropCurrency] = React.useState<string | null>(null);
  const [cashCountedByRoute, setCashCountedByRoute] = React.useState<{
    readonly routeRunId: string | null;
    readonly byCurrency: Readonly<Record<string, number | null>>;
  }>({ routeRunId: null, byCurrency: {} });
  const [cashSupervisorByRoute, setCashSupervisorByRoute] = React.useState<{
    readonly routeRunId: string | null;
    readonly byCurrency: Readonly<Record<string, string>>;
  }>({ routeRunId: null, byCurrency: {} });
  const [verifiedCashDrops, setVerifiedCashDrops] = React.useState<{
    readonly routeRunId: string | null;
    readonly byCurrency: Readonly<Record<string, MobileV2CashDropLastDrop>>;
  }>({ routeRunId: null, byCurrency: {} });
  const [cashPhoto, setCashPhoto] = React.useState<{
    artifactId: string;
    routeRunId: string | null;
    currency: string | null;
    countedAmount: number | null;
  } | null>(null);
  const [cashPhotoCaptureBusy, setCashPhotoCaptureBusy] = React.useState(false);
  const [cashPhotoCaptureError, setCashPhotoCaptureError] = React.useState<string | null>(null);
  const SAMPLE_COD_LEDGER = MOBILE_V2_PREVIEW_COD_LEDGER;
  const liveCodLedgerStops = React.useMemo<ReadonlyArray<MobileV2CodLedgerStop>>(() => {
    if (isShowcase) return SAMPLE_COD_LEDGER.stops;
    return routeRpc.data?.rows !== undefined
      ? buildMobileV2CodLedgerStops(routeRpc.data.rows)
      : EMPTY_MOBILE_V2_COD_LEDGER_STOPS;
  }, [isShowcase, routeRpc.data?.rows, SAMPLE_COD_LEDGER.stops]);
  const liveCodLedgerTotals = projectMobileV2CodLedgerTotals(
    liveCodLedgerStops,
    isShowcase ? SAMPLE_COD_LEDGER.currency : null,
  );
  const liveCodLedgerMixed = liveCodLedgerTotals.length > 1;
  const liveCodLedgerSingle = liveCodLedgerMixed ? undefined : liveCodLedgerTotals[0];
  const routeCashTotals = liveCashDrop.routeCashTotals ?? [];
  const unrecordedCashAmount = routeCashTotals.find((total) => total.currency === null)?.collectedAmount;
  const unrecordedCashStopIds = React.useMemo(() => liveCodLedgerStops
    .filter((stop) => stop.state === "paid" && stop.currency === null)
    .map((stop) => stop.id), [liveCodLedgerStops]);
  const liveHasUnrecordedCash = unrecordedCashAmount !== undefined || unrecordedCashStopIds.length > 0;
  const routeRecordedCurrencies = new Set(
    routeCashTotals
      .map((total) => total.currency?.trim().toUpperCase())
      .filter((currency): currency is string => currency !== undefined && /^[A-Z]{3}$/.test(currency)),
  );
  const liveCashDropMixed = liveCodLedgerMixed || routeRecordedCurrencies.size > 1;
  const ledgerHasOnlyUnrecordedStops = liveCodLedgerStops.length > 0 && liveCodLedgerTotals.length === 0;
  const singleCashDropFallbackCurrency = isShowcase
    ? SAMPLE_COD_LEDGER.currency
    : liveHasUnrecordedCash || ledgerHasOnlyUnrecordedStops
      ? null
      : liveCashDrop.expectedCurrency === undefined
        ? liveCodLedgerSingle?.currency ?? null
        : liveCashDrop.expectedCurrency;
  const liveCodLedgerRouteExpected = liveCodLedgerSingle?.expected ?? 0;
  const liveCodLedgerRoutePaid = liveCodLedgerSingle?.collected ?? 0;
  const liveCodLedgerExpected = isShowcase
    ? SAMPLE_COD_LEDGER.expected
    : liveCodLedgerRouteExpected > 0
      ? liveCodLedgerRouteExpected
      : liveCashDrop.expectedSar;
  const shouldMergeCodLedgerTotals =
    !isShowcase && (liveCashDropMixed || liveCashDrop.expectedCurrency === undefined);
  const codLedgerFallbackAmount = isShowcase
    ? SAMPLE_COD_LEDGER.expected
    : liveCodLedgerSingle?.currency === singleCashDropFallbackCurrency && liveCodLedgerRouteExpected > 0
      ? liveCodLedgerRouteExpected
      : liveCashDrop.expectedSar;
  const liveCashDropHandovers = React.useMemo(
    () =>
      resolveMobileV2CodHandovers({
        routeCashTotals: isShowcase ? undefined : liveCashDrop.routeCashTotals,
        ledgerTotals: shouldMergeCodLedgerTotals ? liveCodLedgerTotals : undefined,
        hasUnrecordedCash: isShowcase ? false : liveHasUnrecordedCash || ledgerHasOnlyUnrecordedStops,
        fallback:
          singleCashDropFallbackCurrency === null
            ? null
            : { currency: singleCashDropFallbackCurrency, amount: liveCashDrop.expectedSar },
      }),
    [
      isShowcase,
      ledgerHasOnlyUnrecordedStops,
      liveCashDrop.expectedSar,
      liveCashDrop.routeCashTotals,
      liveCodLedgerTotals,
      liveHasUnrecordedCash,
      shouldMergeCodLedgerTotals,
      singleCashDropFallbackCurrency,
    ],
  );
  const liveCodLedgerHandovers = React.useMemo(
    () =>
      resolveMobileV2CodHandovers({
        routeCashTotals: isShowcase ? undefined : liveCashDrop.routeCashTotals,
        ledgerTotals: shouldMergeCodLedgerTotals ? liveCodLedgerTotals : undefined,
        hasUnrecordedCash: isShowcase ? false : liveHasUnrecordedCash || ledgerHasOnlyUnrecordedStops,
        fallback:
          singleCashDropFallbackCurrency === null
            ? null
            : { currency: singleCashDropFallbackCurrency, amount: codLedgerFallbackAmount },
      }),
    [
      codLedgerFallbackAmount,
      isShowcase,
      ledgerHasOnlyUnrecordedStops,
      liveCashDrop.routeCashTotals,
      liveCodLedgerTotals,
      liveHasUnrecordedCash,
      shouldMergeCodLedgerTotals,
      singleCashDropFallbackCurrency,
    ],
  );
  const activeCashDropHandover = React.useMemo(() => {
    if (liveCashDropHandovers.length === 0) return null;
    if (selectedCashDropCurrency !== null) {
      const match = liveCashDropHandovers.find((entry) => entry.currency === selectedCashDropCurrency);
      if (match !== undefined) return match;
    }
    return liveCashDropHandovers[0] ?? null;
  }, [liveCashDropHandovers, selectedCashDropCurrency]);
  const liveCashDropCurrency = activeCashDropHandover?.currency ?? null;
  const liveCashDropExpected = activeCashDropHandover?.amount ?? liveCashDrop.expectedSar;
  const cashCountedForCurrency =
    liveCashDropCurrency !== null && cashCountedByRoute.routeRunId === activeRouteRunId
      ? (cashCountedByRoute.byCurrency[liveCashDropCurrency] ?? null)
      : null;
  // #600: live counted cash starts empty; only the showcase pre-fills it.
  const cashCountedEffective = cashCountedForCurrency ?? (isShowcase ? liveCashDropExpected : null);
  const cashSupervisorEffective =
    liveCashDropCurrency !== null && cashSupervisorByRoute.routeRunId === activeRouteRunId
      ? (cashSupervisorByRoute.byCurrency[liveCashDropCurrency] ?? "")
      : "";
  const cashPhotoArtifactId =
    cashPhoto !== null &&
    cashPhoto.routeRunId === activeRouteRunId &&
    cashPhoto.currency === liveCashDropCurrency &&
    (cashPhoto.countedAmount === null || cashPhoto.countedAmount === cashCountedEffective)
      ? cashPhoto.artifactId
      : null;
  const routeVerifiedDrops =
    verifiedCashDrops.routeRunId === activeRouteRunId ? verifiedCashDrops.byCurrency : undefined;
  const cashDropReadbacksByCurrency = React.useMemo(
    () =>
      resolveMobileV2CashDropReadbacksByCurrency({
        lastDrop: liveCashDrop.lastDrop ?? null,
        savedDropsByCurrency: routeVerifiedDrops,
      }),
    [liveCashDrop.lastDrop, routeVerifiedDrops],
  );
  const cashDropReadbacks = React.useMemo(
    () =>
      resolveMobileV2CashDropReadbacks({
        lastDrop: liveCashDrop.lastDrop ?? null,
        savedDropsByCurrency: routeVerifiedDrops,
      }),
    [liveCashDrop.lastDrop, routeVerifiedDrops],
  );
  const activeCashDropLastDrop =
    liveCashDropHandovers.length > 1
      ? (liveCashDropCurrency === null ? null : (cashDropReadbacksByCurrency[liveCashDropCurrency] ?? null))
      : (liveCashDrop.lastDrop ?? null);
  const recordVerifiedCashDrop = React.useCallback(
    (drop: MobileV2CashDropLastDrop | null | undefined, currency: string) => {
      if (drop == null) return;
      setVerifiedCashDrops((prev) => ({
        routeRunId: activeRouteRunId,
        byCurrency: {
          ...(prev.routeRunId === activeRouteRunId ? prev.byCurrency : {}),
          [currency]: drop,
        },
      }));
    },
    [activeRouteRunId],
  );
  const liveCodLedgerCurrency = liveCodLedgerSingle?.currency ??
    (liveCodLedgerStops.length === 0 && !liveCashDropMixed ? liveCashDropCurrency : null);
  const latestDrop = liveCashDrop.lastDrop;
  const sameCurrencyDrop = latestDrop?.currency === liveCodLedgerCurrency ? latestDrop : null;
  const liveCodLedgerCollected = isShowcase
    ? SAMPLE_COD_LEDGER.collected
    : sameCurrencyDrop?.actualSar ?? liveCodLedgerRoutePaid;
  const liveCodLedgerArmedExpected = isShowcase
    ? SAMPLE_COD_LEDGER.collected
    : sameCurrencyDrop?.expectedSar ?? liveCodLedgerRoutePaid;
  const SAMPLE_SETTLEMENTS = MOBILE_V2_PREVIEW_SETTLEMENTS;
  const settlementsRpc = useFieldopsSettlementsRpc({ fallback: SAMPLE_SETTLEMENTS });
  const liveSettlements = resolveFieldopsSettlementsDisplayEnvelope(
    settlementsRpc.data,
    SAMPLE_SETTLEMENTS,
    isShowcase,
  );

  const preShiftShiftId = isShowcase
    ? MOBILE_V2_PREVIEW_PRE_SHIFT.shiftId
    : activeRouteRunId ?? props.driverShift?.activeOpsSessionId ?? null;
  const onboardingReadbackRpc = useFieldopsOnboardingReadbackRpc({
    shiftId: preShiftShiftId,
  });
  // #600: live checklists start unanswered; only the showcase pre-fills.
  const [cleaningCheckedIds, setCleaningCheckedIds] = React.useState<ReadonlyArray<string>>(
    () => (isShowcase ? MOBILE_V2_PREVIEW_CLEANING.checkedIds : []),
  );
  const [cleaningPhotoArtifact, setCleaningPhotoArtifact] =
    React.useState<MobileV2PodCapturedArtifact | null>(null);
  const [cleaningPhotoRegistering, setCleaningPhotoRegistering] = React.useState(false);
  const [cleaningCaptureError, setCleaningCaptureError] = React.useState<string | null>(null);
  const [cleaningReadbackPending, setCleaningReadbackPending] = React.useState(false);
  const [cleaningReadbackError, setCleaningReadbackError] = React.useState<string | null>(null);
  const [cleaningVerifiedReadback, setCleaningVerifiedReadback] =
    React.useState<MobileV2OnboardingCleaningReadback | null>(null);
  const [kycBusyKey, setKycBusyKey] = React.useState<string | null>(null);
  const [kycVehiclePlateDraft, setKycVehiclePlate] = React.useState<string | null>(() =>
    isShowcase ? MOBILE_V2_PREVIEW_KYC_VEHICLE.plate : null,
  );
  const [kycVehicleVinDraft, setKycVehicleVin] = React.useState<string | null>(() =>
    isShowcase ? MOBILE_V2_PREVIEW_KYC_VEHICLE.vin : null,
  );
  const [kycVehicleYearDraft, setKycVehicleYear] = React.useState<string | null>(() =>
    isShowcase ? MOBILE_V2_PREVIEW_KYC_VEHICLE.year : null,
  );
  const [kycVehicleModelDraft, setKycVehicleModel] = React.useState<string | null>(() =>
    isShowcase ? MOBILE_V2_PREVIEW_KYC_VEHICLE.model : null,
  );
  const [kycDocCaptureError, setKycDocCaptureError] = React.useState<string | null>(null);
  const [kycIstimaraArtifact, setKycIstimaraArtifact] =
    React.useState<MobileV2PodCapturedArtifact | null>(null);
  const [kycIstimaraRegistering, setKycIstimaraRegistering] = React.useState(false);
  const [kycVehicleReadbackPending, setKycVehicleReadbackPending] = React.useState(false);
  const [kycVehicleError, setKycVehicleError] = React.useState<string | null>(null);
  const [vehiclePhotoArtifacts, setVehiclePhotoArtifacts] =
    React.useState<Readonly<Record<string, MobileV2PodCapturedArtifact>>>({});
  const [vehiclePhotoBusyAngleId, setVehiclePhotoBusyAngleId] =
    React.useState<MobileV2VehicleAngleId | null>(null);
  const [vehiclePhotoCaptureError, setVehiclePhotoCaptureError] = React.useState<string | null>(null);
  const [vehiclePhotosReadbackPending, setVehiclePhotosReadbackPending] = React.useState(false);
  const [vehiclePhotosReadbackError, setVehiclePhotosReadbackError] = React.useState<string | null>(null);
  const [vehiclePhotosVerifiedReadback, setVehiclePhotosVerifiedReadback] =
    React.useState<MobileV2OnboardingVehiclePhotosReadback | null>(null);
  const [preShiftHealthOk, setPreShiftHealthOk] = React.useState(
    isShowcase ? MOBILE_V2_PREVIEW_PRE_SHIFT.healthOk : false,
  );
  const [preShiftReadbackPending, setPreShiftReadbackPending] = React.useState(false);
  const [preShiftReadbackError, setPreShiftReadbackError] = React.useState<string | null>(null);
  const [preShiftVerifiedReadback, setPreShiftVerifiedReadback] =
    React.useState<MobileV2OnboardingPreShiftReadback | null>(null);
  // A pass from an earlier shift says nothing about this one.
  const latestPreShiftReadback = [preShiftVerifiedReadback, onboardingReadbackRpc.data?.latestPreShift]
    .find((pass) => pass?.shiftId === preShiftShiftId) ?? null;
  const preShiftCleared = mobileV2PreShiftReadbackConfirmsHealthOk(latestPreShiftReadback, preShiftShiftId);
  React.useEffect(() => {
    if (isShowcase) return;
    setPreShiftHealthOk(preShiftCleared);
  }, [isShowcase, preShiftCleared, preShiftShiftId]);
  const preShiftChecks = useMobileV2PreShiftChecks({
    policyItems: onboardingReadbackRpc.data?.policy.checklistItems,
    shiftId: preShiftShiftId,
    shiftCleared: preShiftCleared,
    locale: ctx.locale,
  });
  const liveCleaningItems = React.useMemo<ReadonlyArray<MobileV2CleaningItem>>(() => {
    const policyItems = onboardingReadbackRpc.data?.policy.cleaningItems ?? [];
    if (policyItems.length > 0) return localizeMobileV2PolicyItems(policyItems, ctx.locale);
    return isShowcase ? MOBILE_V2_PREVIEW_CLEANING.items : [];
  }, [ctx.locale, isShowcase, onboardingReadbackRpc.data?.policy.cleaningItems]);
  const liveKycDocs = React.useMemo<ReadonlyArray<MobileV2KycDocSpec>>(
    () => buildMobileV2KycDocs(
      onboardingReadbackRpc.data?.documents ?? [],
      onboardingReadbackRpc.data?.policy.requiredDocuments ?? [],
      strings,
    ),
    [onboardingReadbackRpc.data?.documents, onboardingReadbackRpc.data?.policy.requiredDocuments, strings],
  );
  const liveVehicleAngles = React.useMemo<ReadonlyArray<MobileV2VehicleAngle>>(() => {
    const policyAngles = onboardingReadbackRpc.data?.policy.vehiclePhotoAngles ?? [];
    const ids = policyAngles.filter(isMobileV2VehicleAngleId);
    const effective = ids.length > 0 ? ids : (["front", "rear", "left", "right"] satisfies ReadonlyArray<MobileV2VehicleAngleId>);
    const labels: Record<MobileV2VehicleAngleId, string> = {
      front: strings.kycVehiclePhotosScreen.angleFront,
      rear: strings.kycVehiclePhotosScreen.angleRear,
      left: strings.kycVehiclePhotosScreen.angleLeft,
      right: strings.kycVehiclePhotosScreen.angleRight,
    };
    const hints: Record<MobileV2VehicleAngleId, string> = {
      front: strings.kycVehiclePhotosScreen.frontHint,
      rear: strings.kycVehiclePhotosScreen.rearHint,
      left: strings.kycVehiclePhotosScreen.sideHint,
      right: strings.kycVehiclePhotosScreen.sideHint,
    };
    return Object.freeze(effective.map((id) => Object.freeze({ id, label: labels[id], hint: hints[id] })));
  }, [onboardingReadbackRpc.data?.policy.vehiclePhotoAngles, strings.kycVehiclePhotosScreen]);
  const liveCapturedVehicleAngleIds = React.useMemo<ReadonlyArray<MobileV2VehicleAngleId>>(() => {
    const latest = onboardingReadbackRpc.data?.latestVehiclePhotos ?? null;
    // Rejected photos have to be taken again.
    const readbackIds = latest === null || latest.state === "rejected" ? [] : latest.capturedAngleIds;
    const artifactIds = Object.keys(vehiclePhotoArtifacts);
    return Object.freeze(
      [...new Set([...readbackIds, ...artifactIds])]
        .filter(isMobileV2VehicleAngleId),
    );
  }, [onboardingReadbackRpc.data?.latestVehiclePhotos, vehiclePhotoArtifacts]);
  const latestVehicleReadback = onboardingReadbackRpc.data?.latestVehicle ?? null;
  const kycVehiclePlate = kycVehiclePlateDraft ?? latestVehicleReadback?.plate ?? "";
  const kycVehicleVin = kycVehicleVinDraft ?? latestVehicleReadback?.vin ?? "";
  const kycVehicleYear = kycVehicleYearDraft ?? latestVehicleReadback?.year ?? "";
  const kycVehicleModel = kycVehicleModelDraft ?? latestVehicleReadback?.model ?? "";
  // Nothing typed or photographed since the saved registration.
  const kycVehicleUnchanged = latestVehicleReadback !== null && kycIstimaraArtifact === null
    && kycVehiclePlate === latestVehicleReadback.plate && kycVehicleVin === latestVehicleReadback.vin
    && kycVehicleYear === latestVehicleReadback.year && kycVehicleModel === latestVehicleReadback.model;
  const kycIstimaraStatus: MobileV2IstimaraStatus = kycIstimaraArtifact !== null
    ? "uploaded"
    : latestVehicleReadback === null
      ? "pending"
      : latestVehicleReadback.state === "rejected"
        ? "rejected"
        : ["approved", "verified", "cleared"].includes(latestVehicleReadback.state) ? "approved" : "uploaded";
  const latestVehiclePhotoReadback =
    vehiclePhotosVerifiedReadback ?? onboardingReadbackRpc.data?.latestVehiclePhotos ?? null;
  // #600: null until the onboarding policy read has data; the pre-shift
  // tab shows that read's loading or error state, never the demo cadence.
  const livePreShiftCadence = React.useMemo<MobileV2PreShiftCadenceSummary | null>(() => {
    if (isShowcase) {
      return {
        ...MOBILE_V2_PREVIEW_PRE_SHIFT.cadence,
        cleaningCadenceLabel: formatFieldOpsCleaningCadence(
          MOBILE_V2_PREVIEW_PRE_SHIFT.cadence.cleaningCadenceHours ?? 0,
          ctx.locale,
        ),
      };
    }
    const policy = onboardingReadbackRpc.data?.policy;
    if (policy === undefined) return null;
    const hours = Math.max(0, policy.cleaningCadenceHours);
    return {
      photoCadenceDays: Math.max(1, Math.round(policy.photoCadenceHours / 24)),
      cleaningCadenceHours: hours,
      cleaningCadenceLabel: formatFieldOpsCleaningCadence(hours, ctx.locale),
      healthAttestation: policy.healthAttestation,
    };
  }, [ctx.locale, isShowcase, onboardingReadbackRpc.data?.policy]);
  const livePreShiftBlockers = React.useMemo<ReadonlyArray<MobileV2PreShiftBlocker>>(() => {
    if (isShowcase) return MOBILE_V2_PREVIEW_PRE_SHIFT.blockers;
    const requirements = onboardingReadbackRpc.data?.requirements;
    const blockers: MobileV2PreShiftBlocker[] = [];
    if (preShiftShiftId === null) {
      blockers.push({
        id: "shift",
        icon: "alert",
        title: strings.preShiftGateScreen.startShift,
        sub: strings.preShiftGateScreen.shiftRequired,
        cta: strings.preShiftGateScreen.openMore,
        severity: "high",
        route: "mobile-more",
      });
    }
    if (requirements === undefined || requirements.docsComplete === false) {
      blockers.push({
        id: "docs",
        icon: "doc",
        title: strings.preShiftGateScreen.completeDocuments,
        sub: strings.preShiftGateScreen.documentsRequired,
        cta: strings.preShiftGateScreen.openDocuments,
        severity: "high",
        route: "mobile-kyc-id",
      });
    }
    if (requirements === undefined || requirements.vehicleSubmitted === false) {
      blockers.push({
        id: "vehicle",
        icon: "truck",
        title: strings.preShiftGateScreen.submitRegistration,
        sub: strings.preShiftGateScreen.registrationRequired,
        cta: strings.preShiftGateScreen.openRegistration,
        severity: "med",
        route: "mobile-kyc-vehicle",
      });
    }
    if (requirements === undefined || requirements.vehiclePhotosSubmitted === false) {
      blockers.push({
        id: "vehicle-photos",
        icon: "camera",
        title: strings.preShiftGateScreen.refreshPhotos,
        sub: strings.preShiftGateScreen.photosRequired,
        cta: strings.preShiftGateScreen.openVehicle,
        severity: "med",
        route: "mobile-kyc-vehicle-photos",
      });
    }
    if (requirements === undefined || requirements.cleaningAttested === false) {
      blockers.push({
        id: "cleaning",
        icon: "sparkle",
        title: strings.preShiftGateScreen.dailyCleaning,
        sub: strings.preShiftGateScreen.cleaningRequired,
        cta: strings.preShiftGateScreen.logCleaning,
        severity: "med",
        route: "mobile-cleaning",
      });
    }
    if (!preShiftChecks.done) {
      const left = preShiftChecks.items.length - preShiftChecks.checkedIds.length;
      blockers.push({
        id: "checklist",
        icon: "shield",
        title: strings.checklistScreen.title,
        sub: formatFieldOpsTemplate(
          selectFieldOpsPluralForm(strings.checklistScreen, "checksLeft", ctx.locale, left),
          { count: formatMobileV2Number(left, ctx.locale) },
          ctx.locale,
        ),
        cta: strings.checklistScreen.openCta,
        severity: "med",
        route: "mobile-pre-shift-checklist",
      });
    }
    // An unknown policy still asks for the attestation (fail closed).
    if ((livePreShiftCadence?.healthAttestation ?? true) && !preShiftHealthOk) {
      blockers.push({
        id: "health",
        icon: "shield",
        title: strings.preShiftGateScreen.healthTitle,
        sub: strings.preShiftGateScreen.healthBody,
        cta: strings.composer.confirm,
        severity: "med",
        route: "mobile-pre-shift",
      });
    }
    return Object.freeze(blockers);
  }, [
    ctx.locale,
    isShowcase,
    strings,
    livePreShiftCadence?.healthAttestation,
    preShiftChecks,
    onboardingReadbackRpc.data?.requirements,
    preShiftHealthOk,
    preShiftShiftId,
  ]);
  const liveTodayBlockers = React.useMemo(
    () => livePreShiftBlockers.map((b) => ({ key: b.id, title: b.title })),
    [livePreShiftBlockers],
  );
  const SAMPLE_EOR = MOBILE_V2_PREVIEW_EOR;
  const eorRpc = useFieldopsEorRpc({ fallback: SAMPLE_EOR, routeRunId: activeRouteRunId, enabled: isShowcase || roleIsDriver });
  const liveEor = eorRpc.data ?? EMPTY_MOBILE_V2_EOR;
  const [eorChecked, setEorChecked] = React.useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );

  // F1 fix: loader / rider / supervisor "Home" tabs are real role-home
  // screens now (previously fell through to a debug sandbox). Each is
  // resolver-backed with a fixture fallback, consistent with the driver
  // `mobile-today` / route wiring.
  const loaderTodayRpc = useFieldopsLoaderTodayRpc({ fallback: MOBILE_V2_PREVIEW_LOADER_TODAY, enabled: isShowcase || roleIsLoader });
  const liveLoaderToday = loaderTodayRpc.data ?? buildNeutralFieldopsLoaderTodayEnvelope(MOBILE_V2_PREVIEW_LOADER_TODAY);
  // Amounts keep their own currency; these screens can hold one without.
  const tenantCurrency = useFieldopsTenantCurrency({
    enabled: activeTabId === "mobile-hub-pickup" || activeTabId === "mobile-settlements" ||
      activeTabId === "mobile-rider-today",
  });
  const tenantTimeZone = useFieldopsTenantTimeZone({
    enabled: !isShowcase && (activeTabId === "mobile-route" || activeTabId === "mobile-pod"),
  });
  const riderTodayRpc = useFieldopsRiderTodayRpc({ fallback: MOBILE_V2_PREVIEW_RIDER_TODAY, enabled: isShowcase || roleIsRider });
  const liveRiderToday = riderTodayRpc.data ?? EMPTY_MOBILE_V2_RIDER_TODAY;
  const supervisorQueueRpc = useFieldopsSupervisorQueueRpc({
    fallback: { ...MOBILE_V2_PREVIEW_SUPERVISOR_QUEUE, canDecide: false },
    enabled: isShowcase || roleIsSupervisor || activeTabId === "mobile-supervisor-today",
  });
  const supervisorDecision = useFieldopsSubmitSupervisorDecisionMutation();
  const liveSupervisorQueue = supervisorQueueRpc.data ?? EMPTY_MOBILE_V2_SUPERVISOR_QUEUE;
  const canDecideSupervisorApprovals = !isShowcase && supervisorQueueRpc.isSuccess && liveSupervisorQueue.canDecide;
  const supervisorPendingCount = formatMobileV2Number(liveSupervisorQueue.queue.length, ctx.locale);
  const [supervisorActiveId, setSupervisorActiveId] = React.useState<string | null>(null);

  // E3 fix: shell-chrome identity (drawer header + More screen) is
  // sourced from `resolve_fieldops_profile_v1` (the caller's real
  // users.full_name + a stable display badge) — NOT inline
  // `"Khalid Al-Hashimi"` / `"DRV-2026-0042"` literals. The
  // `MOBILE_V2_PREVIEW_USER` fixture is the preview/offline fallback
  // only. The resolver is the single identity source for every role.
  const profileRpc = useFieldopsProfileRpc({ fallback: MOBILE_V2_PREVIEW_PROFILE });
  const profile = profileRpc.data ?? EMPTY_MOBILE_V2_PROFILE;
  // #600: while the live profile read loads or fails, the identity card shows that state, not a profile.
  const profileIdentityState: MobileV2MoreIdentityState | undefined = profileRpc.data !== undefined
    ? undefined
    : profileRpc.isError
      ? {
          kind: "error",
          message: formatMobileV2UserError(profileRpc.error, strings.liveReads.profileLoadFailed),
          retryLabel: strings.liveReads.retry,
          onRetry: () => { void profileRpc.refetch(); },
        }
      : { kind: "loading", label: strings.liveReads.profileLoading };
  const walletAmount = (amount: number) =>
    formatMobileV2CurrencyCompact(amount, liveWallet.wallet.currency ?? null, { locale: ctx.locale, exact: true });
  const ledgerCurrencyUnrecorded = ledgerHasOnlyUnrecordedStops ||
    (liveHasUnrecordedCash && !liveCodLedgerMixed && liveCodLedgerCurrency === null);
  const liveCodLedgerSubtitle = ledgerCurrencyUnrecorded
    ? strings.eor.cashUnassigned
    : formatMobileV2CodLedgerSubtitle(liveCodLedgerStops.length, ctx.locale);
  const canOpenTab = (tabId: string): boolean => visibleRoutingItems.some((item) => item.id === tabId);

  // ---------------------------------------------------------------------
  // Write-side mutations — one hook per RPC shipped in
  // 202605120300_fieldops_mobile_v2_write_rpcs_pack_v1.sql. Each binds to
  // its handler below; on error we toast in danger tone; in preview mode
  // the hooks short-circuit and return a synthetic success envelope so
  // optimistic state updates keep flowing.
  // ---------------------------------------------------------------------
  const submitProofMutation = useFieldopsSubmitProofMutation();
  const advanceTripStageMutation = useFieldopsAdvanceTripStageMutation();
  const [tripStageReadbackPending, setTripStageReadbackPending] = React.useState(false);
  const inductParcelMutation = useFieldopsInductParcelMutation();
  const signCashDropMutation = useFieldopsSignCashDropMutation();
  const cashDropSubmitInFlightRef = React.useRef(false);
  const [cashDropReadbackPending, setCashDropReadbackPending] = React.useState(false);
  const cashDropSubmitting = signCashDropMutation.isPending || cashDropReadbackPending;
  const releaseCashDropSubmitLock = React.useCallback(() => {
    cashDropSubmitInFlightRef.current = false;
    setCashDropReadbackPending(false);
  }, []);
  const requestWithdrawMutation = useFieldopsRequestWalletWithdrawMutation();
  const submitHoldDecisionMutation = useFieldopsSubmitHoldDecisionMutation();
  const releaseHubPickupMutation = useFieldopsReleaseHubPickupMutation();
  const retryHubPickupCodeMutation = useFieldopsRetryHubPickupCodeMutation();
  const markReturnReceivedMutation = useFieldopsMarkReturnReceivedMutation();
  const [pickupReadbackPending, setPickupReadbackPending] = React.useState(false);
  const submitKycDocMutation = useFieldopsSubmitKycDocMutation();
  const submitKycVehicleMutation = useFieldopsSubmitKycVehicleMutation();
  const submitVehiclePhotosMutation = useFieldopsSubmitVehiclePhotosMutation();
  const recordCleaningMutation = useFieldopsRecordCleaningCheckMutation();
  const passPreShiftGateMutation = useFieldopsPassPreShiftGateMutation();
  // B1 fix: incident reports now persist via submit_fieldops_incident_v1
  // (previously the "Report incident" action was a toast stub).
  const submitIncidentMutation = useFieldopsSubmitIncidentMutation();
  const submitDamageHoldMutation = useFieldopsSubmitDamageHoldMutation();
  const submitRescheduleMutation = useFieldopsSubmitRescheduleMutation();
  // F2 fix: end-of-route shift-end now submits a REAL reconciliation via
  // submit_fieldops_eod_recon_v1 (previously a toast-only no-op).
  const submitEodReconMutation = useFieldopsSubmitEodReconMutation();
  const confirmRouteDepartureMutation = useFieldopsConfirmRouteDepartureMutation();
  const recordRouteLoadScanMutation = useFieldopsRecordRouteLoadScanMutation();
  const [routeLoadScanReadbackPending, setRouteLoadScanReadbackPending] = React.useState(false);
  const [routeDepartureReadbackPending, setRouteDepartureReadbackPending] = React.useState(false);
  const recordLocationPingMutation = useFieldopsRecordLocationPingMutation();
  const [mapLocationReadback, setMapLocationReadback] =
    React.useState<MobileV2MapLocationReadback>(() => ({
      status: "idle",
      pingId: null,
      capturedAt: null,
      latitude: null,
      longitude: null,
      accuracyM: null,
      routeStopLabel: null,
      message: null,
    }));
  const activeRouteDepartureOpsSessionId = props.driverShift?.activeOpsSessionId ?? null;

  // #983: when the scan policy accepts stop_parcel, stop scans go to the scan
  // ledger and show as scanned only after the stop detail reads them back.
  const scanPolicyQuery = useFieldopsPolicy({
    category: "scan_policy",
    parse: parseMobileV2ScanPolicy,
    fallback: {},
    requireResolved: true,
    enabled: isShowcase || roleIsDriver || roleIsLoader || roleIsRider,
    // The active-role transition changes the policy query key even though
    // scan_policy is tenant-scoped. Keep the last resolved policy visible
    // while the rider-keyed read starts so the pickup action does not become
    // transiently disabled between the role write and its policy readback.
    query: { placeholderData: (previous) => previous },
  });
  const stopScanPlatform = resolveRuntimeMobilePlatform(Platform.OS);
  const scanPolicyScope = hashKey(fieldopsPolicyScope(mobileRpc));
  const { modes: stopScanModes, target: stopScanTarget, notice: scanPolicyNotice } =
    useMobileV2ScanPolicyControls(scanPolicyQuery, stopScanPlatform, online, scanPolicyScope);
  // #602: manual-entry reasons come from the lookup the stop scan command
  // declares, limited to the policy's codes, with catalog text by code.
  const stopScanReasonRows = useFieldopsLookupValues(MOBILE_V2_STOP_SCAN_REASON_CATEGORY, {
    enabled: stopScanModes.includes("manual_entry"),
  });
  const stopScanReasons = React.useMemo(
    () => resolveMobileV2StopScanReasons({
      rows: stopScanReasonRows.data ?? [],
      allowedCodes: readMobileV2StopScanReasonCodes(scanPolicyQuery.data),
      catalog: strings.stopScan.reasons,
    }),
    [scanPolicyQuery.data, stopScanReasonRows.data, strings.stopScan.reasons],
  );
  const recordStopParcelScanMutation = useFieldopsRecordStopParcelScanMutation();
  const [stopScanSheetOpen, setStopScanSheetOpen] = React.useState(false);
  const [stopScanBusy, setStopScanBusy] = React.useState(false);
  const [stopScanStatus, setStopScanStatus] = React.useState<MobileV2StopParcelScanStatus | null>(null);
  const stopScanInFlight = React.useRef(false);
  const stopScanPipelineRef = React.useRef<{
    readonly key: string;
    readonly pipeline: ReturnType<typeof createFieldOpsScanPipeline>;
  } | null>(null);
  // #678: set while the sheet scans a pickup's parcels instead of the active stop's.
  const [stopScanPickup, setStopScanPickup] = React.useState<{
    readonly id: string;
    readonly mode?: MobileScanEntryMode;
  } | null>(null);
  const handleStopParcelBarcode = React.useCallback(async (
    barcode: string,
    mode: MobileScanEntryMode,
    reasonCode?: string,
  ): Promise<void> => {
    if (stopScanPickup !== null && stopScanInFlight.current) return;
    const copy = strings.stopScan;
    if (registeredDeviceId === null) {
      setStopScanStatus({ tone: "error", text: copy.needsDevice });
      return;
    }
    const pickup = stopScanPickup === null
      ? null
      : livePickups.find((entry) => entry.id === stopScanPickup.id) ?? null;
    const task = stopScanPickup !== null
      ? pickup === null ? null : mobileV2PickupScanTask(pickup)
      : (tasksRpc.data ?? []).find((entry) => entry.task_id === activeStopTaskId) ?? null;
    const args = task === null ? null : buildMobileV2StopParcelScanArgs({
      id: newIdempotencyKey(),
      task,
      barcode,
      deviceId: registeredDeviceId,
      opsSessionId: activeRouteDepartureOpsSessionId,
      scanInputMode: mode,
      scanReasonCode: reasonCode ?? null,
      capturedAt: new Date().toISOString(),
    });
    if (args === null) {
      setStopScanStatus({ tone: "error", text: copy.needsStop });
      return;
    }

    // A stop scan is accepted synchronously into a tenant-bound in-memory
    // index. Its RPC/readback and owner-scoped SQLite outbox write run from a
    // deferred batch, so a scanner wedge can deliver a 200-label burst without
    // waiting on disk or network for each key event.
    if (pickup === null) {
      const tenantId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id") ?? "";
      // Query data can briefly retain the previous stop while navigation is
      // settling. Fall back to the existing server path until the readback is
      // for this active stop, never index stale parcels under a new task.
      if (tenantId && liveStop.id === activeStopId) {
        const pipelineKey = `${tenantId}:${activeStopId}:${activeStopTaskId}`;
        if (stopScanPipelineRef.current?.key !== pipelineKey) {
          const lookup = createFieldOpsScanLookup(
            liveStop.parcels
              .filter((parcel) => parcel.code.trim() !== "")
              .map((parcel) => ({
                tenantId,
                barcode: parcel.code,
                parcelId: parcel.id,
                stopId: activeStopTaskId,
              })),
          );
          stopScanPipelineRef.current = {
            key: pipelineKey,
            pipeline: createFieldOpsScanPipeline({
              tenantId,
              lookup,
              initialBarcodes: liveStop.parcels.filter((parcel) => parcel.status === "scanned").map((parcel) => parcel.code),
              persistence: {
                persistBatch: async (events) => {
                  if (stopScanPipelineRef.current?.key === pipelineKey) setStopScanBusy(true);
                  try {
                    for (const event of events) {
                      const eventArgs = event.payload.args as { readonly p_scan: Record<string, unknown> };
                      const eventMode = event.payload.mode as MobileScanEntryMode;
                      const outcome = await submitMobileV2StopParcelScan({
                        args: eventArgs,
                        record: recordStopParcelScanMutation.mutateAsync,
                        refetchStop: stopDetailRpc.refetch,
                        isRetryable: isRetryableRpcError,
                      });
                      emitMobileV2TraceEvent("stop_scan.result", {
                        outcome: outcome.kind,
                        mode: eventMode,
                        ...("readbackError" in outcome && outcome.readbackError !== undefined
                          ? { malformedReadback: true }
                          : {}),
                      });
                      if (stopScanPipelineRef.current?.key === pipelineKey) {
                        setStopScanStatus(
                          outcome.kind === "confirmed"
                            ? { tone: "success", text: copy.confirmed.replace("{code}", () => event.barcode) }
                            : outcome.kind === "unconfirmed"
                              ? { tone: "info", text: copy.notConfirmed }
                              : outcome.kind === "queued"
                                ? { tone: "info", text: copy.queued }
                                : { tone: "error", text: copy.refused },
                        );
                      }
                    }
                  } finally {
                    if (stopScanPipelineRef.current?.key === pipelineKey) setStopScanBusy(false);
                  }
                },
              },
            }),
          };
        }
        const result = stopScanPipelineRef.current.pipeline.accept({
          id: String(args.p_scan.idempotency_key ?? ""),
          barcode,
          payload: { args, mode },
        });
        if (result.kind === "unknown") {
          setStopScanStatus({ tone: "error", text: copy.refused });
        } else if (result.kind === "duplicate") {
          setStopScanStatus({ tone: "info", text: copy.notConfirmed });
        } else {
          setStopScanBusy(true);
        }
        return;
      }
    }

    stopScanInFlight.current = true;
    setStopScanBusy(true);
    try {
      const outcome = pickup === null
        ? await submitMobileV2StopParcelScan({
          args,
          record: recordStopParcelScanMutation.mutateAsync,
          refetchStop: stopDetailRpc.refetch,
          isRetryable: isRetryableRpcError,
        })
        : await submitMobileV2PickupParcelScan({
          args,
          record: recordStopParcelScanMutation.mutateAsync,
          refetchPickups: pickupsRpc.refetch,
          pickup,
          isRetryable: isRetryableRpcError,
        });
      emitMobileV2TraceEvent("stop_scan.result", {
        outcome: outcome.kind,
        mode,
        ...("readbackError" in outcome && outcome.readbackError !== undefined
          ? { malformedReadback: true }
          : {}),
      });
      // `in` on the stop|pickup union leaves `picked` unknown; read it as a number once.
      const picked = "picked" in outcome && typeof outcome.picked === "number" ? outcome.picked : null;
      setStopScanStatus(
        outcome.kind === "confirmed"
          ? {
            tone: "success",
            text: pickup !== null && picked !== null
              ? strings.pickupDetail.scanPicked
                .replace("{picked}", () => formatMobileV2Number(picked, ctx.locale))
                .replace("{expected}", () => formatMobileV2Number(pickup.expectedQty, ctx.locale))
              : copy.confirmed.replace("{code}", () => barcode),
          }
          : outcome.kind === "unconfirmed"
            ? { tone: "info", text: pickup === null ? copy.notConfirmed : strings.pickupDetail.scanNotCounted }
            : outcome.kind === "queued"
              ? { tone: "info", text: copy.queued }
              : { tone: "error", text: mode === "manual_entry" ? copy.manualRefused : copy.refused },
      );
    } finally {
      stopScanInFlight.current = false;
      setStopScanBusy(false);
    }
  }, [
    activeRouteDepartureOpsSessionId,
    activeStopId,
    activeStopTaskId,
    ctx.locale,
    liveStop.parcels,
    livePickups,
    mobileRpc.policyContext,
    pickupsRpc.refetch,
    recordStopParcelScanMutation.mutateAsync,
    registeredDeviceId,
    stopDetailRpc.refetch,
    stopScanPickup,
    strings.pickupDetail,
    strings.stopScan,
    tasksRpc.data,
  ]);

  const openPickup = (id: string): void => {
    setActivePickupId(id);
    setActiveTabId("mobile-pickup-detail");
  };
  // With nothing opened yet the first trip is shown; an opened trip that left
  // the list is never swapped for another one.
  const findOpenTrip = (): MobileV2Trip | undefined =>
    activeTripId === null ? liveTrips[0] : liveTrips.find((x) => x.id === activeTripId);
  const renderMissingTrip = (): React.ReactElement => (
    <MobileV2ListStateView
      theme={ctx.theme}
      locale={ctx.locale}
      isLoading={isMobileV2ListLoading(tripsRpc)}
      isError={tripsRpc.isError}
      onRetry={() => { void tripsRpc.refetch(); }}
    >
      <MobileV2MissingRecordView
        theme={ctx.theme}
        message={activeTripId === null ? strings.trips.noTrips : strings.trips.notFound}
        backLabel={strings.trips.backToTrips}
        onBack={() => setActiveTabId("mobile-trips")}
      />
    </MobileV2ListStateView>
  );
  const sealReadyTrip = liveTrips.find((x) => x.driver === "You" && isMobileV2TripReadyToSeal(x)) ?? null;
  const openTripSealSheet = (trip: MobileV2Trip): void => {
    setTripSealNo("");
    setTripSealSheet(trip);
  };
  const advanceTripStageWithReadback = React.useCallback((input: {
    readonly trip: MobileV2Trip;
    readonly nextStage: MobileV2TripStage;
    readonly sealNo: string | null;
    readonly successMessage: string;
    readonly afterReadback?: () => void;
  }): void => {
    if (advanceTripStageMutation.isPending || tripStageReadbackPending) {
      setToast({
        id: `trip-stage-busy-${Date.now()}`,
        message: strings.trips.confirmingStage,
        kind: "info",
      });
      return;
    }
    if (!isShowcase && !isMobileV2PersistedUuid(input.trip.id)) {
      setToast({
        id: `trip-stage-missing-${Date.now()}`,
        message: strings.trips.routeRequired,
        kind: "danger",
      });
      return;
    }
    void (async () => {
      setTripStageReadbackPending(true);
      try {
        await advanceTripStageMutation.mutateAsync({
          p_trip_id: input.trip.id,
          p_next_stage: input.nextStage,
          p_seal_no: input.sealNo,
        });
        if (isShowcase) {
          setTripStageOverrides((prev) => {
            const next = new Map(prev);
            next.set(input.trip.id, input.nextStage);
            return next;
          });
          setToast({
            id: `trip-stage-${Date.now()}`,
            message: input.successMessage,
            kind: "success",
          });
          input.afterReadback?.();
          return;
        }

        const readback = await refreshMobileV2PodReadback([
          {
            label: "trips",
            refetch: tripsRpc.refetch,
            expect: (data) => mobileV2TripsHaveStage(data, input.trip.id, input.nextStage),
          },
        ]);
        if (!readback.ok) {
          setToast({
            id: `trip-stage-readback-${Date.now()}`,
            message: strings.damageHold.refreshFailed,
            kind: "danger",
          });
          return;
        }
        setTripStageOverrides((prev) => {
          if (!prev.has(input.trip.id)) return prev;
          const next = new Map(prev);
          next.delete(input.trip.id);
          return next;
        });
        setToast({
          id: `trip-stage-${Date.now()}`,
          message: input.successMessage,
          kind: "success",
        });
        input.afterReadback?.();
      } catch (err) {
        if (isMobileV2WriteQueued(err)) {
          setToast({
            id: `trip-stage-queued-${Date.now()}`,
            message: strings.delivered.waitingToSend,
            kind: "info",
          });
          return;
        }
        setToast({
          id: `trip-stage-err-${Date.now()}`,
          message: formatMobileV2UserError(err, strings.rpcErrors.tripStageFailed, strings.routeReadAccess.title),
          kind: "danger",
        });
      } finally {
        setTripStageReadbackPending(false);
      }
    })();
  }, [
    advanceTripStageMutation,
    strings,
    isShowcase,
    tripStageReadbackPending,
    tripsRpc.refetch,
  ]);

  const handleConfirmRouteDeparture = React.useCallback((): void => {
    if (confirmRouteDepartureMutation.isPending || routeDepartureReadbackPending) {
      setToast({
        id: `route-departure-busy-${Date.now()}`,
        message: strings.route.departurePending,
        kind: "info",
      });
      return;
    }
    const routeDepartureInput = buildMobileV2RouteDepartureMutationInput({
      routeRunId: routeRpc.data?.routeRunId ?? null,
      activeOpsSessionId: activeRouteDepartureOpsSessionId,
    });
    if (routeDepartureInput === null) {
      setToast({
        id: `route-departure-missing-${Date.now()}`,
        message: strings.route.departureNeedsRoute,
        kind: "danger",
      });
      return;
    }
    confirmMobileV2Action({
      title: strings.route.confirmDeparture,
      message: strings.route.departurePrompt,
      cancelLabel: strings.confirm.cancelButton,
      confirmLabel: strings.route.confirmDeparture,
      onConfirm: () => {
        void (async () => {
          setRouteDepartureReadbackPending(true);
          try {
            const readback = await confirmRouteDepartureMutation.mutateAsync(routeDepartureInput);
            const routeReadback = await refreshMobileV2PodReadback([
              {
                label: "route",
                refetch: routeRpc.refetch,
                expect: (data) => mobileV2RouteHasDepartureReadback(data, routeDepartureInput.p_route_run_id),
              },
              {
                label: "tasks",
                refetch: tasksRpc.refetch,
                expect: () => true,
              },
            ]);
            if (!routeReadback.ok) {
              setToast({
                id: `route-departure-readback-${Date.now()}`,
                message: strings.route.departureRefreshFailed,
                kind: "danger",
              });
              return;
            }
            const scanOut = readback.scanOut;
            const scanned = Number(scanOut.scanned_stop_count ?? NaN);
            const expected = Number(scanOut.expected_stop_count ?? NaN);
            setToast({
              id: `route-departure-${Date.now()}`,
              message:
                Number.isFinite(scanned) && Number.isFinite(expected)
                  ? formatFieldOpsTemplate(strings.route.departureCounts, { scanned: formatMobileV2Number(scanned, ctx.locale), expected: formatMobileV2Number(expected, ctx.locale) }, ctx.locale)
                  : strings.route.departureConfirmed,
              kind: "success",
            });
          } catch (err) {
            if (isMobileV2WriteQueued(err)) {
              setToast({
                id: `route-departure-queued-${Date.now()}`,
                message: strings.delivered.waitingToSend,
                kind: "info",
              });
              return;
            }
            setToast({
              id: `route-departure-err-${Date.now()}`,
              message: formatMobileV2UserError(err, strings.route.departureBlocked, strings.routeReadAccess.title),
              kind: "danger",
            });
          } finally {
            setRouteDepartureReadbackPending(false);
          }
        })();
      },
    });
  }, [
    activeRouteDepartureOpsSessionId,
    ctx.locale,
    confirmRouteDepartureMutation,
    strings,
    routeDepartureReadbackPending,
    routeRpc,
    tasksRpc,
  ]);

  const handleRecordMapLocation = React.useCallback((): void => {
    if (recordLocationPingMutation.isPending || mapLocationReadback.status === "saving") {
      return;
    }

    const setLocationError = (message: string): void => {
      setMapLocationReadback(buildMobileV2RouteMapLocationError(message));
      setToast({
        id: `route-map-location-err-${Date.now()}`,
        message,
        kind: "danger",
      });
    };

    const selectedStop = routeMapView.active ?? routeMapView.upcoming[0] ?? null;
    const routeStopId = normalizeMobileV2RouteMapStopId(selectedStop);
    const routeRunId = activeRouteRunId;
    const routeStopLabel = buildMobileV2RouteStopStoredLabel(selectedStop);

    if (!isShowcase && registeredDeviceId === null) {
      setLocationError(formatMobileV2SaveLocationMessage("deviceMissing", strings));
      return;
    }
    if (!isShowcase && (routeRunId === null || !isMobileV2PersistedUuid(routeRunId))) {
      setLocationError(formatMobileV2SaveLocationMessage("routeMissing", strings));
      return;
    }
    if (!isShowcase && (routeStopId === null || !isMobileV2PersistedUuid(routeStopId))) {
      setLocationError(formatMobileV2SaveLocationMessage("stopMissing", strings));
      return;
    }

    void (async () => {
      setMapLocationReadback((prev) => ({
        ...prev,
        status: "saving",
        message: formatMobileV2SaveLocationMessage("saving", strings),
      }));
      try {
        let permission = await Location.getForegroundPermissionsAsync();
        if (permission.status !== "granted") {
          permission = await Location.requestForegroundPermissionsAsync();
        }
        if (permission.status !== "granted") {
          throw createMobileV2SaveLocationError("permissionRequired");
        }

        const position = await resolveMobileV2RouteMapPosition({
          getCurrentPosition: () =>
            Location.getCurrentPositionAsync({
              accuracy: Location.Accuracy.Balanced,
            }),
          getLastKnownPosition: () =>
            Location.getLastKnownPositionAsync(MOBILE_V2_ROUTE_MAP_LAST_KNOWN_POSITION_OPTIONS),
        });
        const lat = normalizeMobileV2LocationNumber(position.coords.latitude);
        const lng = normalizeMobileV2LocationNumber(position.coords.longitude);
        if (lat === null || lng === null) {
          throw createMobileV2SaveLocationError("invalidCoordinates");
        }
        const capturedAt = new Date(
          typeof position.timestamp === "number" && Number.isFinite(position.timestamp)
            ? position.timestamp
            : Date.now(),
        ).toISOString();

        const readback = await recordLocationPingMutation.mutateAsync({
          p_ping: {
            device_id: registeredDeviceId,
            route_run_id: routeRunId,
            route_stop_id: routeStopId,
            lat,
            lng,
            accuracy_m: normalizeMobileV2LocationAccuracy(position.coords.accuracy),
            speed_mps: normalizeMobileV2LocationNumber(position.coords.speed),
            heading_deg: normalizeMobileV2LocationHeading(position.coords.heading),
            captured_at: capturedAt,
            metadata: {
              route_label: routeMapView.routeId,
              route_stop_label: routeStopLabel,
              active_tab: "mobile-map",
            },
          },
        });
        const saved = buildMobileV2RouteMapReadback(readback, routeStopLabel, selectedStop, strings);
        setMapLocationReadback(saved);
        setToast({
          id: `route-map-location-${Date.now()}`,
          message: formatMobileV2SaveLocationToast(selectedStop, strings, ctx.locale),
          kind: "success",
        });
      } catch (err) {
        if (isMobileV2WriteQueued(err)) {
          setToast({
            id: `route-map-location-queued-${Date.now()}`,
            message: strings.delivered.waitingToSend,
            kind: "info",
          });
          return;
        }
        setLocationError(formatMobileV2RouteMapLocationError(err, strings));
      }
    })();
  }, [
    activeRouteRunId,
    isShowcase,
    ctx.locale,
    mapLocationReadback.status,
    recordLocationPingMutation,
    registeredDeviceId,
    routeMapView.active,
    routeMapView.routeId,
    routeMapView.upcoming,
    strings,
  ]);

  const pickupFailurePolicyQuery = useFieldopsPolicy({
    category: "pickup_policy",
    parse: parseMobileV2PickupFailureReasons,
    fallback: MOBILE_V2_PICKUP_DEFAULT_FAILURE_REASONS,
    enabled: isShowcase || roleIsDriver || roleIsRider,
  });
  const pickupFailureReasons = React.useMemo(() => {
    const labels: Readonly<Record<string, string>> = strings.pickupDetail.failureReasons;
    return (pickupFailurePolicyQuery.data ?? MOBILE_V2_PICKUP_DEFAULT_FAILURE_REASONS).map((reason) =>
      Object.hasOwn(labels, reason.key) ? { ...reason, label: labels[reason.key]! } : reason,
    );
  }, [pickupFailurePolicyQuery.data, strings.pickupDetail.failureReasons]);

  const submitPickupCloseout = React.useCallback(
    (
      pickup: MobileV2Pickup,
      outcome: "completed" | "failed",
      notes?: string,
      handoff?: {
        confirmedQuantity?: number | null;
        handoverContactName?: string | null;
        handoverNotes?: string | null;
        receiptContext?: string | null;
      },
    ): void => {
      if (pickupReadbackPending || submitProofMutation.isPending) {
        setToast({
          id: `pickup-busy-${Date.now()}`,
          message: strings.pickupDetail.confirming,
          kind: "info",
        });
        return;
      }
      const stopId = pickup.routeStopId ?? pickup.id;
      if (!isShowcase && !isMobileV2PersistedUuid(stopId)) {
        setToast({
          id: `pickup-stop-missing-${Date.now()}`,
          message: strings.pickupDetail.activeStopRequired,
          kind: "danger",
        });
        return;
      }
      const reason = outcome === "failed"
        ? pickupFailureReason.trim() || selectMobileV2PickupFailureReason(pickupFailureReasons)
        : null;
      const failureNotes = outcome === "failed" ? (notes ?? "").trim() : "";
      void (async () => {
        setPickupReadbackPending(true);
        try {
          const confirmedQuantity = Math.max(
            0,
            Math.round(handoff?.confirmedQuantity ?? pickup.picked),
          );
          const capturedAt = new Date().toISOString();
          const handoverContactName = handoff?.handoverContactName?.trim() || null;
          const handoverNotes = handoff?.handoverNotes?.trim() || null;
          const receiptContext =
            handoff?.receiptContext?.trim() ||
            (outcome === "completed" ? pickup.wb : null);
          const proof = await submitProofMutation.mutateAsync({
            p_stop_id: stopId,
            p_outcome: outcome === "completed" ? "delivered" : "failed",
            p_evidence: {
              source: "fieldops_mobile_v2_pickup",
              stop_kind: "pickup",
              pickup_action: outcome === "completed" ? "handoff" : "failure",
              captured_at: capturedAt,
              pod_methods: outcome === "completed" ? "pickup_handoff" : "pickup_failure",
              confirmed_quantity: outcome === "completed" ? confirmedQuantity : null,
              expected_quantity: pickup.expectedQty,
              handover_contact_name: outcome === "completed" ? handoverContactName : null,
              handover_notes: outcome === "completed" ? handoverNotes : null,
              receipt_context: outcome === "completed" ? receiptContext : null,
              reason_code: reason,
              status_reason: reason,
              exception_reason: reason,
              exception_notes: outcome === "failed" ? failureNotes : null,
              pickup: {
                route_stop_id: stopId,
                route_run_id: pickup.routeRunId ?? null,
                shipment_id: pickup.shipmentId ?? null,
                tracking_number: pickup.wb,
                merchant: pickup.merchant,
                expected_quantity: pickup.expectedQty,
                confirmed_quantity: outcome === "completed" ? confirmedQuantity : null,
                handover_contact_name: outcome === "completed" ? handoverContactName : null,
                handover_notes: outcome === "completed" ? handoverNotes : null,
                receipt_context: outcome === "completed" ? receiptContext : null,
                failure_reason: reason,
                failure_notes: outcome === "failed" ? failureNotes : null,
                captured_at: capturedAt,
              },
            },
          });
          const [pickupReadback] = await Promise.all([
            pickupsRpc.refetch(),
            tasksRpc.refetch(),
            routeRpc.refetch(),
          ]);
          if (!isShowcase) {
            const expectedStatus = outcome === "completed" ? "completed" : "failed";
            const updatedPickup = findMobileV2PickupReadback(pickupReadback.data ?? [], pickup);
            if (updatedPickup === null || updatedPickup.status !== expectedStatus) {
              throw new Error("Pickup update did not return the expected status");
            }
            if (outcome === "failed" && updatedPickup.failureReason !== reason) {
              throw new Error("Pickup update did not preserve the failure reason");
            }
            if (outcome === "failed" && failureNotes.length > 0 && updatedPickup.failureNote !== failureNotes) {
              throw new Error("Pickup update did not preserve the failure note");
            }
            if (
              typeof proof.task_event_id !== "string"
              || typeof proof.workflow_run_id !== "string"
              || typeof proof.shipment_action_id !== "string"
              || typeof proof.shipment_id !== "string"
            ) {
              throw new Error("Pickup closeout is missing workflow shipment-action lineage");
            }
            if (updatedPickup.workflowRunId !== proof.workflow_run_id) {
              throw new Error("Pickup update did not preserve workflow lineage");
            }
          }
          setPickupsTab("done");
          setToast({
            id: `pickup-closeout-${Date.now()}`,
            message:
              outcome === "completed"
                ? formatFieldOpsTemplate(strings.pickupDetail.confirmedCounts, { picked: formatMobileV2Number(confirmedQuantity, ctx.locale), expected: formatMobileV2Number(pickup.expectedQty, ctx.locale) }, ctx.locale)
                : formatFieldOpsTemplate(strings.pickupDetail.failureSummary, { reason: getMobileV2PickupFailureReasonLabel(reason ?? "pickup_not_ready", pickupFailureReasons) }, ctx.locale),
            kind: outcome === "completed" ? "success" : "warning",
          });
          setActiveTabId("mobile-pickups");
        } catch (err) {
          const proofStatus = queuedProofStatus(err);
          if (proofStatus !== null) {
            setToast({
              id: `pickup-closeout-queued-${Date.now()}`,
              message: proofStatus === "deferred" ? strings.delivered.proofPendingSync : strings.delivered.waitingToSend,
              kind: "info",
            });
            setActiveTabId("mobile-pickups");
            return;
          }
          setToast({
            id: `pickup-closeout-err-${Date.now()}`,
            message: formatMobileV2UserError(err, strings.rpcErrors.pickupCloseoutFailed, strings.routeReadAccess.title),
            kind: "danger",
          });
        } finally {
          setPickupReadbackPending(false);
        }
      })();
    },
    [
      isShowcase,
      ctx.locale,
      pickupFailureReason,
      pickupFailureReasons,
      strings,
      pickupReadbackPending,
      pickupsRpc,
      routeRpc,
      submitProofMutation,
      tasksRpc,
    ],
  );

  // Hold-queue decision write — shared by the requeue / rto / destroy
  // actions. `note` is the captured operator note (F13: destroy requires
  // a real note; requeue / rto pass null). Maps the FE vocabulary
  // (requeue|rto|destroy) to the RPC vocabulary (reinduct|escalate|discard).
  const applyHoldDecision = React.useCallback(
    (id: string, action: "requeue" | "rto" | "destroy", note: string | null): void => {
      const rpcAction: MobileV2HoldDecisionAction =
        action === "requeue" ? "reinduct" : action === "rto" ? "escalate" : "discard";
      setHoldDecisionReadbackPending(true);
      setHoldDecisionReadbackError(null);
      submitHoldDecisionMutation.mutate(
        { p_hold_id: id, p_action: rpcAction, p_note: note },
        {
          onSuccess: async (write) => {
            const holdReadback = await holdRpc.refetch();
            const latestDecision = readMobileV2HoldDecisionReadback(
              write,
              rpcAction,
              holdReadback.data ?? [],
            );
            if (latestDecision === null) {
              setHoldDecisionReadbackError(
                strings.holdQueueScreen.confirmationMismatch,
              );
              setHoldDecisionReadbackPending(false);
              return;
            }
            setHoldResolved((prev) => {
              const next = new Set(prev);
              next.add(id);
              return next;
            });
            setHoldDecisionReadback(latestDecision);
            setHoldDecisionReadbackPending(false);
            setToast({
              id: `hold-${id}-${Date.now()}`,
              message: strings.holdQueueScreen.decisionActions[rpcAction],
              kind: action === "destroy" ? "warning" : "success",
            });
          },
          onError: (err) => {
            setHoldDecisionReadbackPending(false);
            if (isMobileV2WriteQueued(err)) {
              setToast({ id: `hold-queued-${Date.now()}`, message: strings.delivered.waitingToSend, kind: "info" });
              return;
            }
            setToast({ id: `hold-err-${Date.now()}`, message: formatMobileV2UserError(err, strings.rpcErrors.holdFailed, strings.routeReadAccess.title), kind: "danger" });
          },
        },
      );
    },
    [holdRpc, strings, submitHoldDecisionMutation],
  );

  // B1 fix: run a real native intent (call / WhatsApp / maps / share /
  // copy) and surface the outcome as a toast. The toast is a SECONDARY
  // confirmation — the actual device action is the intent runner. A
  // `no-target` result means the data was missing (e.g. no phone on the
  // stop); `unsupported` / `error` means the OS could not launch it.
  const logRouteIntentEvent = React.useCallback(
    async (event: Record<string, unknown>): Promise<MobileUiEventLogResult> => {
      const recordedAt = new Date().toISOString();
      const normalizedEvents = normalizeMobileUiEvents([event]);
      const eventType = firstMobileUiEventType([event]);
      if (!normalizedEvents.length) {
        return { status: "retryable_failure", eventCount: 0, recordedAt, eventType };
      }

      const args = { p_events: normalizedEvents, p_app: "mobile" };
      if (!isShowcase && online && mobileRpc.supabase !== null) {
        try {
          const { data, error } = await getMobileV2SupabaseSchemaClient(
            mobileRpc.supabase,
            "api",
          ).rpc("ui_log_events_v1", args);
          if (error !== null && error !== undefined) throw error;
          return resolveMobileUiEventLogReadback({
            data,
            expectedEventCount: normalizedEvents.length,
            recordedAt,
            eventType,
          });
        } catch {
          // Fall through to outbox enqueue. The visible readback stays
          // non-successful until backend rows are confirmed.
        }
      }

      if (!isShowcase && mobileRpc.outbox !== undefined) {
        await mobileRpc.outbox.enqueue({ rpc: "ui_log_events_v1", args });
        return {
          status: online ? "queued_pending_sync" : "queued_offline",
          eventCount: 0,
          recordedAt,
          eventType,
        };
      }

      return { status: "retryable_failure", eventCount: 0, recordedAt, eventType };
    },
    [isShowcase, mobileRpc.outbox, mobileRpc.supabase, online],
  );

  const runIntent = React.useCallback(
    (
      action: () => Promise<MobileV2IntentResult>,
      labels: { readonly success: string; readonly missing?: string },
      routeEvent?: {
        readonly eventType: string;
        readonly metadata?: Record<string, unknown>;
      },
    ): void => {
      void (async () => {
        let result: MobileV2IntentResult;
        try {
          result = await action();
        } catch {
          result = { ok: false, reason: "error" };
        }
        if (routeEvent !== undefined) {
          const readback = await logRouteIntentEvent({
            event_type: routeEvent.eventType,
            captured_at: new Date().toISOString(),
            metadata: {
              app: "fieldops",
              platform: Platform.OS,
              opened: result.ok,
              route_run_id: activeRouteRunId,
              route_stop_id: isMobileV2PersistedUuid(activeStopId) ? activeStopId : null,
              task_id: activeStopTaskId,
              tracking: liveStop.trackingCode,
              ...routeEvent.metadata,
            },
          });
          setRouteIntentReadback(readback);
        }
        if (result.ok) {
          setToast({ id: `intent-${Date.now()}`, message: labels.success, kind: "success" });
          return;
        }
        const message =
          result.reason === "no-target"
            ? (labels.missing ?? strings.stop.contactUnavailable)
            : strings.shell.intentFailed;
        setToast({ id: `intent-err-${Date.now()}`, message, kind: "danger" });
      })();
    },
    [
      activeRouteRunId,
      activeStopId,
      activeStopTaskId,
      liveStop.customerName,
      liveStop.trackingCode,
      strings,
      logRouteIntentEvent,
    ],
  );

  // B1 fix: shared sign-out — confirm, then run the FieldOps sign-out
  // lifecycle in the native shell (props.onSignOut, #986). Routed through
  // confirmMobileV2Action so the prompt renders on the web preview
  // (Alert.alert is a no-op there). The `?v2=preview` showcase has no
  // session, so it stays an explicit preview no-op toast.
  const handleSignOut = React.useCallback((): void => {
    const runSignOut = (): void => {
      if (props.onSignOut === undefined) {
        setToast({ id: `out-${Date.now()}`, message: strings.login.signedOutPreview, kind: "warning" });
        return;
      }
      void Promise.resolve(podEvidence?.invalidate()).then(() => props.onSignOut?.()).catch(() => {
        // The driver is still signed in: say so and offer the same sign-out again.
        confirmMobileV2Action({
          title: strings.confirm.signOutFailedTitle,
          message: strings.confirm.signOutFailedMessage,
          confirmLabel: strings.liveReads.retry,
          cancelLabel: strings.confirm.cancelButton,
          onConfirm: runSignOut,
        });
      });
    };
    confirmMobileV2Action({
      title: strings.confirm.signOutTitle,
      message: strings.confirm.signOutMessage,
      confirmLabel: strings.confirm.signOutButton,
      cancelLabel: strings.confirm.cancelButton,
      destructive: true,
      onConfirm: runSignOut,
    });
  }, [podEvidence, props, strings]);

  // B1 fix: manual sync REALLY drains the offline outbox in the native
  // shell (props.onManualSync replays queued mutations through the live
  // supabase client). The `?v2=preview` showcase has no live outbox so
  // it stays a preview no-op toast.
  const handleManualSync = React.useCallback((): void => {
    if (props.onManualSync !== undefined) {
      const toastId = `sync-${Date.now()}`;
      setToast({ id: toastId, message: strings.outbox.syncingToast, kind: "info" });
      void Promise.resolve(props.onManualSync())
        .then((result) => {
          if (result && result.skippedByPolicy === true) {
            setToast({ id: toastId, message: strings.actionAccessibility.syncPolicy, kind: "warning" });
          }
        })
        .catch(() => {
          setToast({ id: `sync-err-${Date.now()}`, message: strings.outbox.syncFailedToast, kind: "danger" });
        });
      return;
    }
    setToast({ id: `sync-${Date.now()}`, message: strings.outbox.manualSyncTriggeredToast, kind: "info" });
  }, [props, strings]);

  // #2200: "Clear dead" confirms first, then drops non-retriable entries,
  // as the older Outbox screen did. A dead departure entry stops blocking
  // departure once it is cleared.
  const clearDeadLock = React.useRef(false);
  const [clearingDeadOutbox, setClearingDeadOutbox] = React.useState(false);
  const onClearDeadOutbox = props.onClearDeadOutbox;
  const handleClearDeadOutbox = React.useCallback((): void => {
    confirmMobileV2ClearDeadOutbox({
      copy: strings.outbox,
      confirm: confirmMobileV2Action,
      lock: clearDeadLock,
      clear: async () => {
        setClearingDeadOutbox(true);
        try {
          if (onClearDeadOutbox !== undefined) return await onClearDeadOutbox();
          setShowcaseDeadCleared(true);
          return { retained: 0 };
        } finally {
          setClearingDeadOutbox(false);
        }
      },
      onRetained: () => {
        setToast({ id: `outbox-clear-dead-err-${Date.now()}`, message: strings.outbox.clearDeadRetained, kind: "danger" });
      },
    });
  }, [onClearDeadOutbox, strings]);

  // E12: POD proof writes target a real `route_stops` UUID — the
  // persisted key is `activeStopId`, which onTaskPress sets to the
  // tapped task's `stop:<uuid>` id with the prefix stripped. It must
  // NOT use `liveStop.id`: the stop-detail resolver
  // (`resolve_fieldops_stop_detail_v1`) sets the envelope `id` to the
  // shipment tracking number / `STP-xxxxxx` DISPLAY string, never the
  // row UUID — so `isMobileV2PersistedUuid(liveStop.id)` is false for
  // every real stop and would block every production POD write.
  // A non-persisted `activeStopId` only occurs in the `?v2=preview`
  // showcase (no live client) — there the outcome is recorded
  // optimistically; a fixture id sent to submit_fieldops_proof_v1 would
  // fail Postgres UUID parsing (22P02). In the native shell a
  // non-persisted id is treated as an error (the stop never resolved)
  // — never a fabricated success.
  // #984: handover modes come from the lookup the tasks.complete command declares.
  const handoverModeRows = useFieldopsLookupValues(MOBILE_V2_HANDOVER_MODE_CATEGORY, {
    // Loaded with the shell, not on the proof screen: a driver who goes offline
    // before the first delivery still has the stored list.
    enabled: true,
  });
  const submitPodProof = (
    outcome: "delivered" | "failed" | "partial",
    evidence: Record<string, unknown>,
    onRecorded: (proofStatus: MobileV2DeliveredReceipt["proofStatus"]) => void,
    expectedProofKeys?: ReadonlyArray<string>,
    expectedPartialParcelCodes?: ReadonlyArray<string>,
  ): void => {
    if (submitProofMutation.isPending || podReadbackPending) {
      setToast({
        id: `pod-busy-${Date.now()}`,
        message: strings.pod.syncingProof,
        kind: "info",
      });
      return;
    }
    if (!isMobileV2PersistedUuid(activeStopId)) {
      if (isShowcase) {
        // `?v2=preview` showcase — no live client; the design canvas
        // records the outcome optimistically on-device.
        onRecorded(online ? "confirmed" : "queued");
      } else {
        // Native shell with a non-persisted stop id — the real stop row
        // never resolved. Surface honest guidance; never fabricate a
        // POD success or claim a proof was written.
        setToast({
          id: `pod-stop-${Date.now()}`,
          message: strings.pod.reopenStop,
          kind: "warning",
        });
      }
      return;
    }
    const stopTaskId = activeStopTaskId;
    const expectedCodCollectionAmount =
      outcome === "delivered"
      && expectedProofKeys?.includes("cod") === true
      && liveStop.cod?.amount !== undefined
      && Number.isFinite(liveStop.cod.amount)
      && liveStop.cod.amount > 0
        ? liveStop.cod.amount
        : null;
    if (activeStopTerminalState !== null) {
      setPodReadbackPending(true);
      void refreshMobileV2PodReadback([
        {
          label: "stop_detail",
          refetch: stopDetailRpc.refetch,
        },
        {
          label: "route",
          refetch: routeRpc.refetch,
          expect: (data) => mobileV2RouteHasStopStatus(data, stopTaskId, activeStopTerminalState),
        },
        {
          label: "tasks",
          refetch: tasksRpc.refetch,
          expect: (data) => mobileV2TasksHaveRouteStopStatus(data, stopTaskId, activeStopTerminalState),
        },
      ]).then((readback) => {
        setToast({
          id: `pod-terminal-${Date.now()}`,
          message: readback.ok
            ? strings.stop.alreadyComplete
            : strings.damageHold.refreshFailed,
          kind: readback.ok ? "info" : "danger",
        });
        setActiveTabId("mobile-stop");
      }).finally(() => setPodReadbackPending(false));
      return;
    }
    const expectedStatus = outcome === "delivered" ? "done" : outcome === "partial" ? "partial" : "failed";
    setPodReadbackPending(true);
    submitProofMutation.mutate(
      { p_stop_id: activeStopId, p_outcome: outcome, p_evidence: evidence },
      {
        onSuccess: () => {
          void refreshMobileV2PodReadback([
            {
              label: "stop_detail",
              refetch: stopDetailRpc.refetch,
              expect: (data) => mobileV2StopDetailHasPodReadback(
                data,
                outcome,
                expectedProofKeys,
                expectedPartialParcelCodes,
              ) && (
                expectedCodCollectionAmount === null
                || mobileV2StopDetailHasCodCollectionReadback(data, expectedCodCollectionAmount)
              ),
            },
            {
              label: "route",
              refetch: routeRpc.refetch,
              expect: (data) => mobileV2RouteHasStopStatus(data, stopTaskId, expectedStatus),
            },
            {
              label: "tasks",
              refetch: tasksRpc.refetch,
              expect: (data) => mobileV2TasksHaveRouteStopStatus(data, stopTaskId, expectedStatus),
            },
          ]).then((readback) => {
            if (!readback.ok) {
              setToast({
                id: `pod-readback-${Date.now()}`,
                message: strings.damageHold.refreshFailed,
                kind: "danger",
              });
              return;
            }
            onRecorded("confirmed");
          }).finally(() => setPodReadbackPending(false));
        },
        onError: (err) => {
          setPodReadbackPending(false);
          const proofStatus = queuedProofStatus(err);
          if (proofStatus !== null) {
            onRecorded(proofStatus);
            return;
          }
          // #984, #1757: a known refusal gets its translated recovery text, any
          // other error the translated generic one; a refused mode also
          // reloads the list to choose again.
          const refusal = resolveMobileV2PodProofRefusal(err, strings.pod);
          if (refusal?.kind === "handover_mode") void handoverModeRows.refetch();
          setToast({
            id: `pod-err-${Date.now()}`,
            message: refusal?.message ?? strings.pod.proofFailed,
            kind: "danger",
          });
        },
      },
    );
  };

  const showDelivered = activeTabId === "mobile-pod" && delivered !== null && delivered.stopTaskId === activeStopTaskId;
  const nextStopAfterDelivery = showDelivered
    ? routeRows.find((row) => row.id !== activeStopTaskId && ["current", "pending", "sla"].includes(row.status)) ?? null
    : null;
  // The confirmation belongs to this visit; leaving it returns the stop to its own screen.
  React.useEffect(() => {
    if (activeTabId !== "mobile-pod") setDelivered(null);
  }, [activeTabId]);

  // Live reads use scoped policy RPCs. The gallery uses its preview defaults.
  const podPolicyQuery = useFieldopsPolicy({
    category: "mobile_pod_policy",
    parse: parseMobileV2PodPolicy,
    fallback: MOBILE_V2_POD_DEFAULT_POLICY,
    enabled: isShowcase || roleIsDriver || roleIsRider,
  });
  const loaderPolicyQuery = useFieldopsPolicy({
    category: "mobile_loader_policy",
    parse: parseMobileV2LoaderPolicy,
    fallback: MOBILE_V2_LOADER_DEFAULT_POLICY,
    enabled: isShowcase || roleIsLoader,
  });
  const appliedLoaderPolicyRef =
    React.useRef<typeof loaderPolicyQuery.data>(undefined);
  React.useEffect(() => {
    const resolvedPolicy = loaderPolicyQuery.data;
    if (
      resolvedPolicy === undefined ||
      appliedLoaderPolicyRef.current === resolvedPolicy
    )
      return;
    appliedLoaderPolicyRef.current = resolvedPolicy;
    setLoaderMode(resolvedPolicy.defaultMode);
  }, [loaderPolicyQuery.data]);
  const damageHoldPolicyQuery = useFieldopsPolicy({
    category: "mobile_damage_severity_policy",
    parse: parseMobileV2DamageHoldPolicy,
    fallback: MOBILE_V2_DAMAGE_HOLD_DEFAULT_POLICY,
    enabled: isShowcase || roleIsDriver || roleIsSupervisor,
  });
  const mapPolicyQuery = useFieldopsPolicy({
    category: "map_policy",
    parse: normalizeResolvedMobileMapPolicy,
    fallback: DEFAULT_MOBILE_MAP_POLICY,
    requireResolved: true,
    enabled: isShowcase || roleIsDriver || roleIsRider,
  });
  const reschedulePolicyQuery = useFieldopsPolicy({
    category: "delivery_slot_policy",
    parse: parseMobileV2ReschedulePolicy,
    fallback: MOBILE_V2_RESCHEDULE_DEFAULT_POLICY,
    enabled: isShowcase || roleIsDriver,
  });
  const podPolicy = podPolicyQuery.data ?? MOBILE_V2_POD_DEFAULT_POLICY;
  const loaderPolicy = React.useMemo(
    () => limitLoaderPolicyToSubmittable(
      loaderPolicyQuery.data ?? MOBILE_V2_LOADER_DEFAULT_POLICY,
      pickedLoaderAction,
    ),
    [loaderPolicyQuery.data, pickedLoaderAction],
  );
  const loaderActionKey = resolveMobileV2ScanActionKey(pickedLoaderAction, activeRole, loaderPolicy);
  const damageHoldPolicy = damageHoldPolicyQuery.data ?? MOBILE_V2_DAMAGE_HOLD_DEFAULT_POLICY;
  const mapPolicy = mapPolicyQuery.data ?? (isShowcase ? DEFAULT_MOBILE_MAP_POLICY : null);
  const reschedulePolicy = reschedulePolicyQuery.data ?? MOBILE_V2_RESCHEDULE_DEFAULT_POLICY;
  const effectiveReschedulePolicy = React.useMemo(
    () => reschedulePolicy.timeZone
      ? reschedulePolicy
      : Object.freeze({ ...reschedulePolicy, timeZone: tenantTimeZone ?? "" }),
    [reschedulePolicy, tenantTimeZone],
  );
  const rescheduleWindows = React.useMemo(
    () =>
      isShowcase
        ? MOBILE_V2_PREVIEW_RESCHEDULE_WINDOWS
        : buildMobileV2RescheduleWindows({
            policy: effectiveReschedulePolicy,
            currentWindow: liveStop.window,
          }),
    [effectiveReschedulePolicy, isShowcase, liveStop.window],
  );
  const loaderSessionContext = loaderPolicy.sessionContext;
  const handleStartLoaderSession = React.useCallback((): void => {
    if (activeRole !== "loader") {
      setLoaderSessionErrorCode("loader_role_required");
      return;
    }
    const liveActiveOpsSessionId = liveLoaderToday.activeOpsSessionId.trim();
    if (activeLoaderSession !== null || liveActiveOpsSessionId.length > 0 || loaderSessionMutating) {
      return;
    }
    const supabase = mobileRpc.supabase;
    if (supabase === null) {
      setLoaderSessionErrorCode("sign_in_required");
      return;
    }
    if (!online) {
      setLoaderSessionErrorCode("connection_required");
      return;
    }
    if (registeredDeviceId === null) {
      setLoaderSessionErrorCode("device_registration_required");
      return;
    }
    if (loaderSessionContext === null) {
      setLoaderSessionErrorCode("loader_bay_required");
      return;
    }
    setLoaderSessionErrorCode(null);
    setLoaderSessionMutating(true);
    void (async () => {
      const openedAt = new Date().toISOString();
      const client = getMobileV2SupabaseSchemaClient(supabase, "api") as unknown as {
        rpc: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: unknown; error: { message?: string } | null }>;
      };
      const { data, error } = await client.rpc(
        "open_ops_session_v1",
        await withMobileV2Attestation(mobileRpc, "open_ops_session_v1", {
          p_input: buildMobileV2StartLoaderSessionInput({
            deviceId: registeredDeviceId,
            openedAt,
            context: loaderSessionContext,
          }),
        }),
      );
      if (error !== null && error !== undefined) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      const opsSessionId =
        row !== null &&
        typeof row === "object" &&
        "ops_session_id" in row &&
        typeof (row as { ops_session_id?: unknown }).ops_session_id === "string"
          ? (row as { ops_session_id: string }).ops_session_id
          : null;
      if (opsSessionId === null || opsSessionId.trim() === "") {
        throw new Error("Loader session did not return an ops_session_id.");
      }
      setActiveLoaderSession({ opsSessionId, openedAt, context: loaderSessionContext });
      await Promise.all([loaderTodayRpc.refetch(), sortationRpc.refetch()]);
      setToast({
        id: `loader-session-${Date.now()}`,
        message: strings.more.loaderSessionReady.replace("{bay}", () => formatMobileV2Bay(loaderSessionContext.bay, ctx.locale)),
        kind: "success",
      });
    })()
      .catch((error: unknown) => {
        logDebugFailure("failed to start loader session", error);
        setLoaderSessionErrorCode("loader_start_failed");
      })
      .finally(() => setLoaderSessionMutating(false));
  }, [
    activeLoaderSession,
    activeRole,
    ctx.locale,
    liveLoaderToday.activeOpsSessionId,
    loaderSessionContext,
    loaderSessionMutating,
    loaderTodayRpc,
    mobileRpc.attestRpc,
    mobileRpc.supabase,
    online,
    registeredDeviceId,
    sortationRpc,
    strings.more,
  ]);
  const loaderSessionPanel = React.useMemo<MobileV2LoaderSessionPanel | undefined>(() => {
    if (activeRole !== "loader") return undefined;
    const policyContext: MobileV2LoaderSessionContext | null = activeLoaderSession?.context ?? loaderSessionContext;
    const liveBay = liveLoaderToday.bay.length > 0 ? liveLoaderToday.bay : null;
    const hydratedOpsSessionId = liveLoaderToday.activeOpsSessionId.trim();
    const activeOpsSessionId =
      activeLoaderSession?.opsSessionId ?? (hydratedOpsSessionId.length > 0 ? hydratedOpsSessionId : null);
    return {
      activeOpsSessionId,
      bay: liveBay ?? policyContext?.bay ?? null,
      waveLabel:
        liveLoaderToday.waveLabel.length > 0
          ? liveLoaderToday.waveLabel
          : policyContext?.waveLabel ?? null,
      routeLabel:
        liveLoaderToday.routeLabel.length > 0
          ? liveLoaderToday.routeLabel
          : policyContext?.routeLabel ?? null,
      cutOff:
        liveLoaderToday.cutOff.length > 0
          ? liveLoaderToday.cutOff
          : policyContext?.cutOff ?? null,
      canStart: activeOpsSessionId === null && online && registeredDeviceId !== null && policyContext !== null,
      isMutating: loaderSessionMutating,
      errorCode: loaderSessionErrorCode,
      readinessLabel:
        activeOpsSessionId !== null
          ? strings.more.readinessSessionReady
          : policyContext === null
            ? strings.more.readinessLoaderNoBay
            : online && registeredDeviceId !== null
              ? strings.more.readinessLoaderReady
              : strings.more.readinessRegisterDevice,
      onStartSession: handleStartLoaderSession,
    };
  }, [
    activeLoaderSession,
    activeRole,
    handleStartLoaderSession,
    liveLoaderToday.bay,
    liveLoaderToday.cutOff,
    liveLoaderToday.activeOpsSessionId,
    liveLoaderToday.routeLabel,
    liveLoaderToday.waveLabel,
    loaderSessionContext,
    loaderSessionErrorCode,
    loaderSessionMutating,
    online,
    registeredDeviceId,
    strings.more,
  ]);
  const livePodCurrency = liveStop.paymentCollection?.currency ?? liveStop.cod?.currency ?? null;
  const activePodPolicy = React.useMemo(
    () => resolveMobileV2PodPolicyForStop(podPolicy, liveStop.proofChecklist),
    [podPolicy, liveStop.proofChecklist],
  );

  const podEvidenceTransport = React.useMemo<EvidenceTransport | null>(() => {
    if (mobileRpc.supabase === null) return null;
    return {
      upload: async (record, bytes) => {
        const result = await mobileRpc.supabase!.storage.from(record.bucket).upload(record.storageKey, bytes, {
          contentType: record.mimeType,
          upsert: false,
        });
        if (result.error !== null) throw result.error;
      },
      register: async (record) => {
        const result = await getMobileV2SupabaseSchemaClient(mobileRpc.supabase!, "api").rpc(
          record.registrationRpc,
          { p_artifact: record.payload },
        );
        if (result.error !== null) throw result.error;
        const artifactId = resolveMobileV2ArtifactId(result.data);
        if (artifactId === null) throw new Error("POD artifact registration did not return an artifact id.");
        return artifactId;
      },
    };
  }, [mobileRpc.supabase]);

  const attachRecoveredPodEvidence = React.useCallback(async (
    manager: ReturnType<typeof createPendingEvidence>,
    scope: EvidenceScope,
  ): Promise<void> => {
    const records = await manager.list(scope);
    const recovered = records
      .filter((record) => record.phase === "registered" && typeof record.artifactId === "string")
      .map((record) => ({
        artifactId: record.artifactId!,
        kind: record.kind,
        method: (record.evidenceTag as MobileV2PodMethod | undefined) ?? null,
        capturedAt: record.capturedAt,
        storageKey: record.storageKey,
      } satisfies MobileV2PodCapturedArtifact));
    if (recovered.length === 0) return;
    setPodCapturedArtifactsByStopId((current) => {
      const existing = current.get(activeStopId) ?? EMPTY_MOBILE_V2_POD_ARTIFACTS;
      const ids = new Set(existing.map((artifact) => artifact.artifactId));
      const merged = [...existing, ...recovered.filter((artifact) => !ids.has(artifact.artifactId))];
      const next = new Map(current);
      next.set(activeStopId, Object.freeze(merged));
      return next;
    });
  }, [activeStopId]);

  React.useEffect(() => {
    if (podEvidence === null || podEvidenceScope === null || podEvidenceTransport === null || !online) return;
    let active = true;
    void drainPendingEvidence(podEvidence, podEvidenceScope, podEvidenceTransport, {
      isOnline: () => active && online,
    }).then(async () => {
      if (!active) return;
      await attachRecoveredPodEvidence(podEvidence, podEvidenceScope);
    }).catch((error: unknown) => {
      logDebugFailure("failed to drain POD evidence", error);
    });
    return () => {
      active = false;
    };
  }, [attachRecoveredPodEvidence, online, podEvidence, podEvidenceScope, podEvidenceTransport]);

  const registerPodArtifact = React.useCallback(async (
    input: MobileV2PodArtifactCaptureInput,
  ): Promise<MobileV2PodCapturedArtifact> => {
    const capturedAt = input.capturedAt;
    if (isShowcase || mobileRpc.supabase === null) {
      return {
        artifactId: `preview-${input.kind}-${newIdempotencyKey()}`,
        kind: input.kind,
        method: input.method,
        capturedAt,
        storageKey: null,
      };
    }
    if (!isMobileV2PersistedUuid(activeStopId)) {
      throw new Error("Delivery proof capture requires an active stop.");
    }
    const organizationId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id");
    if (organizationId === null) {
      throw new Error("Organization context is missing for POD artifact capture.");
    }

    const location = input.kind === "photo" ? await readGrantedPhotoLocation() : null;
    const bytes = buildMobileV2PodArtifactBytes(input);
    const storageBucket = MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET;
    const storageKey = buildMobileV2PodArtifactStorageKey({
      organizationId,
      routeStopId: activeStopId,
      kind: input.kind,
      extension: input.extension,
      uniqueId: newIdempotencyKey(),
    });
    const payload: Record<string, unknown> = {
      organization_id: organizationId,
      storage_bucket: storageBucket,
      storage_key: storageKey,
      mime_type: input.mimeType,
      size_bytes: bytes.byteLength,
      source_system: "fieldops_mobile_v2",
      metadata: {
        app: "fieldops",
        surface: "mobile_v2_pod",
        route_stop_id: activeStopId,
        tracking: liveStop.id,
        customer_name: liveStop.customerName,
        proof_type: input.method,
        artifact_kind: input.kind,
        captured_at: capturedAt,
        ...(location === null ? {} : { location }),
        ...(input.metadata ?? {}),
      },
    };
    try {
      if (podEvidence !== null) {
        if (podEvidenceScope === null || podEvidenceTransport === null) {
          throw new Error("POD evidence actor context is missing.");
        }
        const record: PendingEvidence = {
          id: storageKey,
          kind: input.kind === "signature" ? "signature" : "photo",
          storageKey,
          bucket: storageBucket,
          mimeType: input.mimeType,
          capturedAt,
          registrationRpc: podEvidenceScope.registrationRpc,
          evidenceTag: input.method ?? undefined,
          payload,
          bytes: encodeEvidenceBytes(bytes),
          phase: "pending",
          attempts: 0,
        };
        await podEvidence.stage(podEvidenceScope, record, 8);
        if (!online) throw new Error("pod_evidence_offline");
        let settled: PendingEvidence;
        try {
          settled = await podEvidence.settle(podEvidenceScope, record.id, podEvidenceTransport);
        } catch (error) {
          void drainPendingEvidence(podEvidence, podEvidenceScope, podEvidenceTransport, {
            isOnline: () => online,
          }).then(() => attachRecoveredPodEvidence(podEvidence, podEvidenceScope)).catch(() => undefined);
          throw error;
        }
        if (!settled.artifactId) throw new Error("POD artifact registration did not return an artifact id.");
        return {
          artifactId: settled.artifactId,
          kind: input.kind,
          method: input.method,
          capturedAt,
          storageKey,
          location,
        };
      }
      const upload = await mobileRpc.supabase.storage.from(storageBucket).upload(storageKey, bytes, {
        contentType: input.mimeType,
        upsert: false,
      });
      if (upload.error !== null) throw upload.error;

      const registerResult = await getMobileV2SupabaseSchemaClient(mobileRpc.supabase, "api").rpc("register_mobile_artifact_v1", { p_artifact: payload });
      if (registerResult.error !== null) throw registerResult.error;
      const artifactId = resolveMobileV2ArtifactId(registerResult.data);
      if (artifactId === null) {
        throw new Error("POD artifact registration did not return an artifact id.");
      }
      return {
        artifactId,
        kind: input.kind,
        method: input.method,
        capturedAt,
        storageKey,
        location,
      };
    } finally {
      // The capture is persisted by the server. Do not retain a full decoded
      // image in the JS heap after upload or registration fails.
      new Uint8Array(bytes).fill(0);
    }
  }, [activeStopId, attachRecoveredPodEvidence, isShowcase, liveStop.customerName, liveStop.id, mobileRpc.policyContext, mobileRpc.supabase, online, podEvidence, podEvidenceScope, podEvidenceTransport]);

  const openDamageHoldForActiveStop = React.useCallback((): void => {
    if (!resolveMobileV2StopAllowedActions(liveStop.closeout, activeStopTerminalState).has("flag_damage_hold")) {
      return;
    }
    const choice = resolveMobileV2StopParcelChoice(activeStopId, liveStop.parcels, stopParcelSelection);
    if (choice.kind === "none") {
      setToast({
        id: `damage-hold-no-parcel-${Date.now()}`,
        message: strings.stop.noParcelToHold,
        kind: "warning",
      });
      return;
    }
    if (choice.kind === "pick") {
      setToast({
        id: `damage-hold-pick-parcel-${Date.now()}`,
        message: strings.stop.pickDamagedParcel,
        kind: "warning",
      });
      return;
    }
    const { parcel } = choice;
    setDamageHoldParcelId(parcel.id);
    setDamageHoldParcelLabel(parcel.code.trim() !== "" ? parcel.code : parcel.id);
    setDamageHoldSeverityId(damageHoldPolicy.severities[0]?.id ?? null);
    setDamageHoldNote("");
    setDamageHoldPhotoArtifact(null);
    setDamageHoldReadbackError(null);
    setDamageHoldVerifiedReadback(null);
    setDamageHoldSheetOpen(true);
  }, [
    activeStopId,
    activeStopTerminalState,
    damageHoldPolicy.severities,
    liveStop.closeout,
    liveStop.parcels,
    stopParcelSelection,
    strings.stop,
  ]);

  const [reassignOpen, setReassignOpen] = React.useState(false);
  const reassignCandidates = useMobileV2ReassignCandidates(
    canRequestReassignment && activeTabId === "mobile-stop"
      && (isShowcase || isMobileV2PersistedUuid(activeStopId))
      && !isMobileV2StopClosedState(resolveMobileV2StopCloseoutState(liveStop.closeout, activeStopTerminalState))
      ? activeStopId
      : null,
    MOBILE_V2_PREVIEW_REASSIGN_CANDIDATES,
  );
  const openRescheduleForActiveStop = React.useCallback((): void => {
    if (!resolveMobileV2StopAllowedActions(liveStop.closeout, activeStopTerminalState).has("reschedule_stop")) {
      setToast({
        id: `reschedule-terminal-${Date.now()}`,
        message: strings.rescheduleSheet.completedStop,
        kind: "warning",
      });
      return;
    }
    if (!isShowcase && !isMobileV2PersistedUuid(activeStopId)) {
      setToast({
        id: `reschedule-missing-stop-${Date.now()}`,
        message: strings.rescheduleSheet.activeStopRequired,
        kind: "danger",
      });
      return;
    }
    setRescheduleWindowId(rescheduleWindows[0]?.id ?? null);
    setRescheduleNote("");
    setRescheduleReadbackError(null);
    setRescheduleVerifiedReadback(null);
    setRescheduleSheetOpen(true);
  }, [activeStopId, activeStopTerminalState, isShowcase, liveStop.closeout, rescheduleWindows, strings.rescheduleSheet]);

  const markReturnReceivedForActiveStop = React.useCallback((): void => {
    if (returningStopId === activeStopId) return;
    if (!resolveMobileV2StopAllowedActions(liveStop.closeout, activeStopTerminalState).has("mark_return_received")) return;
    if (!isShowcase && !isMobileV2PersistedUuid(activeStopId)) return;
    const stopId = activeStopId;
    setReturningStopId(stopId);
    markReturnReceivedMutation.mutate(
      { p_stop_id: stopId },
      {
        onSuccess: async () => {
          try {
            const [stopReadback] = await Promise.all([
              stopDetailRpc.refetch(),
              routeRpc.refetch(),
              tasksRpc.refetch(),
              returnsRpc.refetch(),
            ]);
            const confirmed = isShowcase || stopReadback.data?.closeout?.state === "returned";
            setToast({
              id: `stop-rto-${Date.now()}`,
              message: confirmed ? strings.stop.returnRecorded : strings.stop.returnConfirmationPending,
              kind: confirmed ? "success" : "warning",
            });
          } catch {
            setToast({
              id: `stop-rto-err-${Date.now()}`,
              message: strings.stop.returnConfirmationPending,
              kind: "warning",
            });
          } finally {
            setReturningStopId(null);
          }
        },
        onError: (err) => {
          setReturningStopId(null);
          if (isMobileV2WriteQueued(err)) {
            setToast({
              id: `stop-rto-queued-${Date.now()}`,
              message: strings.delivered.waitingToSend,
              kind: "info",
            });
            return;
          }
          setToast({
            id: `stop-rto-fail-${Date.now()}`,
            message: strings.stop.returnRecordFailed,
            kind: "danger",
          });
        },
      },
    );
  }, [
    activeStopId,
    activeStopTerminalState,
    isShowcase,
    liveStop.closeout,
    markReturnReceivedMutation,
    returningStopId,
    returnsRpc,
    routeRpc,
    stopDetailRpc,
    strings.delivered.waitingToSend,
    strings.stop,
    tasksRpc,
  ]);

  const handleSubmitReschedule = React.useCallback((): void => {
    if (!resolveMobileV2StopAllowedActions(liveStop.closeout, activeStopTerminalState).has("reschedule_stop")) {
      return;
    }
    setRescheduleReadbackError(null);
    setRescheduleVerifiedReadback(null);
    const selectedWindow = rescheduleWindows.find((entry) => entry.id === rescheduleWindowId) ?? null;
    if (selectedWindow === null) {
      setRescheduleReadbackError(strings.rescheduleSheet.windowRequired);
      return;
    }
    if (!isShowcase && !isMobileV2PersistedUuid(activeStopId)) {
      setRescheduleReadbackError(strings.rescheduleSheet.routeStopRequired);
      return;
    }
    const note = rescheduleNote.trim();
    setRescheduleReadbackPending(true);
    void (async () => {
      try {
        const submittedAt = new Date().toISOString();
        const write = await submitRescheduleMutation.mutateAsync({
          p_stop_id: activeStopId,
          p_window_start: selectedWindow.startIso,
          p_window_end: selectedWindow.endIso,
          p_note: note.length > 0 ? note : null,
        });
        const readback = buildMobileV2RescheduleReadback({
          write,
          window: selectedWindow,
          timeZone: effectiveReschedulePolicy.timeZone,
          note: note.length > 0 ? note : null,
          submittedAt,
        });
        if (readback === null) {
          throw new Error("Reschedule saved, but the confirmation was not available yet.");
        }
        if (!isShowcase) {
          const [stopReadback] = await Promise.all([
            stopDetailRpc.refetch(),
            routeRpc.refetch(),
            tasksRpc.refetch(),
          ]);
          if (!mobileV2StopDetailMatchesRescheduleWindow(stopReadback.data ?? null, selectedWindow, effectiveReschedulePolicy.timeZone)) {
            throw new Error("Reschedule saved, but confirmation did not match yet.");
          }
        }
        setRescheduleVerifiedReadback(readback);
        setToast({
          id: `reschedule-${Date.now()}`,
          message: strings.rescheduleSheet.confirmedHeading,
          kind: "success",
        });
      } catch (error) {
        if (isMobileV2WriteQueued(error)) {
          setRescheduleReadbackError(null);
          setToast({
            id: `reschedule-queued-${Date.now()}`,
            message: strings.delivered.waitingToSend,
            kind: "info",
          });
          return;
        }
        const message = formatMobileV2UserError(error, strings.rpcErrors.rescheduleFailed, strings.routeReadAccess.title);
        setRescheduleReadbackError(message);
        setToast({
          id: `reschedule-err-${Date.now()}`,
          message,
          kind: "danger",
        });
      } finally {
        setRescheduleReadbackPending(false);
      }
    })();
  }, [
    activeStopId,
    activeStopTerminalState,
    isShowcase,
    liveStop.closeout,
    rescheduleNote,
    rescheduleWindowId,
    rescheduleWindows,
    routeRpc,
    stopDetailRpc,
    submitRescheduleMutation,
    strings,
    tasksRpc,
  ]);

  const handleDamageHoldPhotoCapture = React.useCallback(async (
    capture?: MobileV2DamageHoldPhotoCapture,
  ): Promise<void> => {
    setDamageHoldReadbackError(null);
    setDamageHoldVerifiedReadback(null);
    if (capture === undefined) {
      if (isShowcase) {
        setDamageHoldPhotoArtifact((current) =>
          current === null
            ? {
                artifactId: `preview-damage-hold-${newIdempotencyKey()}`,
                kind: "photo",
                method: null,
                capturedAt: new Date().toISOString(),
                storageKey: "preview/damage-hold.jpg",
              }
            : null,
        );
        return;
      }
      setDamageHoldReadbackError(strings.damageHold.cameraRequired);
      return;
    }
    setDamageHoldCaptureBusy(true);
    try {
      const artifact = await registerPodArtifact({
        kind: "photo",
        method: null,
        mimeType: capture.mimeType,
        extension: "jpg",
        capturedAt: capture.capturedAt,
        base64: capture.base64,
        metadata: {
          surface: "mobile_v2_damage_hold",
          parcel_id: damageHoldParcelId,
          tracking: liveStop.trackingCode,
          artifact_kind: "photo",
          capture_usage: "damage_hold",
        },
      });
      setDamageHoldPhotoArtifact(artifact);
      setToast({
        id: `damage-hold-photo-${Date.now()}`,
        message: strings.damageHold.photoRegistered,
        kind: "success",
      });
    } catch (error) {
      // Catalog copy only: server and storage errors are English and may name internals.
      setDamageHoldReadbackError(strings.damageHold.photoRegisterFailed);
      throw error;
    } finally {
      setDamageHoldCaptureBusy(false);
    }
  }, [
    damageHoldParcelId,
    isShowcase,
    liveStop.trackingCode,
    registerPodArtifact,
    strings.damageHold,
  ]);

  const handleSubmitDamageHold = React.useCallback((): void => {
    if (!resolveMobileV2StopAllowedActions(liveStop.closeout, activeStopTerminalState).has("flag_damage_hold")) {
      return;
    }
    setDamageHoldReadbackError(null);
    setDamageHoldVerifiedReadback(null);
    const parcelId = damageHoldParcelId;
    const severityId = damageHoldSeverityId;
    const note = damageHoldNote.trim();
    const photoPath = damageHoldPhotoArtifact?.storageKey ?? null;
    if (parcelId === null || (!isShowcase && !isMobileV2PersistedUuid(parcelId))) {
      setDamageHoldReadbackError(strings.damageHold.parcelRequired);
      return;
    }
    if (severityId === null) {
      setDamageHoldReadbackError(strings.damageHold.severityRequired);
      return;
    }
    if (note.length < 3) {
      setDamageHoldReadbackError(strings.damageHold.noteRequired);
      return;
    }
    if (!isShowcase && (photoPath === null || photoPath.trim() === "")) {
      setDamageHoldReadbackError(strings.damageHold.photoRequired);
      return;
    }
    const submittedPhotoPath = photoPath ?? "preview/damage-hold.jpg";
    submitDamageHoldMutation.mutate(
      {
        p_parcel_id: parcelId,
        p_severity_id: severityId,
        p_note: note,
        p_photo_path: submittedPhotoPath,
      },
      {
        onSuccess: async (write) => {
          // The held parcel's pick is spent; the next hold asks again.
          setStopParcelSelection(null);
          setDamageHoldReadbackPending(true);
          try {
            // Refetch the stop detail so the shared server stop-state projection
            // surfaces the open hold state and reason on the held parcel (#1767).
            const [latestReadback] = await Promise.all([
              latestDamageHoldRpc.refetch(),
              holdRpc.refetch(),
              stopDetailRpc.refetch(),
            ]);
            const latest = latestReadback.data ?? null;
            if (
              !isShowcase &&
              !mobileV2DamageHoldMatchesWrite(
                latest,
                write,
                parcelId,
                severityId,
                note,
                submittedPhotoPath,
              )
            ) {
              setDamageHoldReadbackError(strings.damageHold.readbackMismatch);
              setToast({
                id: `damage-hold-readback-err-${Date.now()}`,
                message: strings.damageHold.readbackMismatchToast,
                kind: "danger",
              });
              return;
            }
            setDamageHoldVerifiedReadback(
              latest ?? {
                holdId: String(write.hold_id ?? write.decision_log_id),
                decisionLogId: write.decision_log_id,
                parcelId,
                severityId,
                note,
                photoPath: submittedPhotoPath,
                state: typeof write.state === "string" ? write.state : "open",
                submittedAt: new Date().toISOString(),
              },
            );
            setToast({
              id: `damage-hold-${Date.now()}`,
              message: strings.damageHold.holdConfirmed,
              kind: "success",
            });
          } catch {
            setDamageHoldReadbackError(strings.damageHold.refreshFailed);
          } finally {
            setDamageHoldReadbackPending(false);
          }
        },
        onError: (err) => {
          if (isMobileV2WriteQueued(err)) {
            setDamageHoldReadbackError(null);
            setToast({
              id: `damage-hold-queued-${Date.now()}`,
              message: strings.delivered.waitingToSend,
              kind: "info",
            });
            return;
          }
          // Catalog copy only, as for the photo: the refusal text is English server copy.
          setDamageHoldReadbackError(strings.damageHold.holdFailed);
          setToast({
            id: `damage-hold-err-${Date.now()}`,
            message: strings.damageHold.holdFailed,
            kind: "danger",
          });
        },
      },
    );
  }, [
    activeStopTerminalState,
    damageHoldNote,
    damageHoldParcelId,
    damageHoldPhotoArtifact?.storageKey,
    damageHoldSeverityId,
    holdRpc,
    isShowcase,
    latestDamageHoldRpc,
    liveStop.closeout,
    stopDetailRpc,
    strings.damageHold,
    strings.delivered.waitingToSend,
    submitDamageHoldMutation,
  ]);

  const registerKycDocumentArtifact = React.useCallback(async (
    docKey: string,
    capture: MobileV2KycDocumentCapture,
  ): Promise<MobileV2PodCapturedArtifact> => {
    setKycDocCaptureError(null);
    const capturedAt = capture.capturedAt;
    if (isShowcase || mobileRpc.supabase === null) {
      return {
        artifactId: `preview-kyc-${docKey}-${newIdempotencyKey()}`,
        kind: "identity",
        method: "id",
        capturedAt,
        storageKey: `preview/kyc/${docKey}.jpg`,
      };
    }
    const organizationId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id");
    if (organizationId === null) {
      throw new Error("Organization context is missing for KYC document capture.");
    }

    const bytes = decodeBase64ToArrayBuffer(capture.base64);
    const storageKey = buildMobileV2KycDocumentStorageKey({
      organizationId,
      docKey,
      uniqueId: newIdempotencyKey(),
    });
    const upload = await mobileRpc.supabase.storage
      .from(MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET)
      .upload(storageKey, bytes, {
        contentType: capture.mimeType,
        upsert: false,
      });
    if (upload.error !== null) throw upload.error;

    const registerResult = await getMobileV2SupabaseSchemaClient(mobileRpc.supabase, "api").rpc("register_mobile_artifact_v1", {
      p_artifact: {
        organization_id: organizationId,
        storage_bucket: MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET,
        storage_key: storageKey,
        mime_type: capture.mimeType,
        size_bytes: bytes.byteLength,
        source_system: "fieldops_mobile_v2",
        metadata: {
          app: "fieldops",
          surface: "mobile_v2_kyc_documents",
          active_role: activeRole,
          doc_key: docKey,
          artifact_kind: "identity",
          captured_at: capturedAt,
        },
      },
    });
    if (registerResult.error !== null) throw registerResult.error;
    const artifactId = resolveMobileV2ArtifactId(registerResult.data);
    if (artifactId === null) {
      throw new Error("KYC document artifact registration did not return an artifact id.");
    }
    return {
      artifactId,
      kind: "identity",
      method: "id",
      capturedAt,
      storageKey,
    };
  }, [activeRole, isShowcase, mobileRpc.policyContext, mobileRpc.supabase]);

  const registerIstimaraArtifact = React.useCallback(async (
    capture: MobileV2IstimaraCapture,
  ): Promise<MobileV2PodCapturedArtifact> => {
    setKycVehicleError(null);
    const capturedAt = capture.capturedAt;
    if (isShowcase || mobileRpc.supabase === null) {
      return {
        artifactId: `preview-istimara-${newIdempotencyKey()}`,
        kind: "identity",
        method: "id",
        capturedAt,
        storageKey: "preview/kyc/istimara.jpg",
      };
    }
    const organizationId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id");
    if (organizationId === null) {
      throw new Error("Organization context is missing for Istimara capture.");
    }

    const bytes = decodeBase64ToArrayBuffer(capture.base64);
    const storageKey = buildMobileV2IstimaraStorageKey({
      organizationId,
      uniqueId: newIdempotencyKey(),
    });
    const upload = await mobileRpc.supabase.storage
      .from(MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET)
      .upload(storageKey, bytes, {
        contentType: capture.mimeType,
        upsert: false,
      });
    if (upload.error !== null) throw upload.error;

    const registerResult = await getMobileV2SupabaseSchemaClient(mobileRpc.supabase, "api").rpc("register_mobile_artifact_v1", {
      p_artifact: {
        organization_id: organizationId,
        storage_bucket: MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET,
        storage_key: storageKey,
        mime_type: capture.mimeType,
        size_bytes: bytes.byteLength,
        source_system: "fieldops_mobile_v2",
        metadata: {
          app: "fieldops",
          surface: "mobile_v2_kyc_vehicle",
          active_role: activeRole,
          artifact_kind: "identity",
          document_type: "istimara",
          captured_at: capturedAt,
        },
      },
    });
    if (registerResult.error !== null) throw registerResult.error;
    const artifactId = resolveMobileV2ArtifactId(registerResult.data);
    if (artifactId === null) {
      throw new Error("Istimara artifact registration did not return an artifact id.");
    }
    return {
      artifactId,
      kind: "identity",
      method: "id",
      capturedAt,
      storageKey,
    };
  }, [activeRole, isShowcase, mobileRpc.policyContext, mobileRpc.supabase]);

  const registerCleaningArtifact = React.useCallback(async (
    capture: MobileV2CleaningPhotoCapture,
  ): Promise<MobileV2PodCapturedArtifact> => {
    setCleaningCaptureError(null);
    const capturedAt = capture.capturedAt;
    const shiftId = preShiftShiftId;
    if (isShowcase || mobileRpc.supabase === null) {
      return {
        artifactId: `preview-cleaning-${newIdempotencyKey()}`,
        kind: "photo",
        method: null,
        capturedAt,
        storageKey: null,
      };
    }
    if (shiftId === null) {
      throw new Error("Cleaning evidence requires an active shift.");
    }
    const organizationId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id");
    if (organizationId === null) {
      throw new Error("Organization context is missing for cleaning evidence capture.");
    }

    const bytes = decodeBase64ToArrayBuffer(capture.base64);
    const storageKey = buildMobileV2CleaningEvidenceStorageKey({
      organizationId,
      shiftId,
      uniqueId: newIdempotencyKey(),
    });
    const upload = await mobileRpc.supabase.storage
      .from(MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET)
      .upload(storageKey, bytes, {
        contentType: capture.mimeType,
        upsert: false,
      });
    if (upload.error !== null) throw upload.error;

    const registerResult = await getMobileV2SupabaseSchemaClient(mobileRpc.supabase, "api").rpc("register_mobile_artifact_v1", {
      p_artifact: {
        organization_id: organizationId,
        storage_bucket: MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET,
        storage_key: storageKey,
        mime_type: capture.mimeType,
        size_bytes: bytes.byteLength,
        source_system: "fieldops_mobile_v2",
        metadata: {
          app: "fieldops",
          surface: "mobile_v2_cleaning",
          active_role: activeRole,
          shift_id: shiftId,
          checked_ids: cleaningCheckedIds,
          artifact_kind: "photo",
          captured_at: capturedAt,
        },
      },
    });
    if (registerResult.error !== null) throw registerResult.error;
    const artifactId = resolveMobileV2ArtifactId(registerResult.data);
    if (artifactId === null) {
      throw new Error("Cleaning artifact registration did not return an artifact id.");
    }
    return {
      artifactId,
      kind: "photo",
      method: null,
      capturedAt,
      storageKey,
    };
  }, [
    activeRole,
    cleaningCheckedIds,
    isShowcase,
    mobileRpc.policyContext,
    mobileRpc.supabase,
    preShiftShiftId,
  ]);

  const registerCashDropArtifact = React.useCallback(async (
    capture?: MobileV2CashDropPhotoCapture,
  ): Promise<void> => {
    const collectingUnrecordedEvidence = liveCashDropCurrency === null && liveHasUnrecordedCash;
    const countedSar = collectingUnrecordedEvidence ? null : cashCountedEffective;
    if (!collectingUnrecordedEvidence && (countedSar === null || liveCashDropCurrency === null)) return;
    setCashPhotoCaptureBusy(true);
    setCashPhotoCaptureError(null);
    const copy = strings.cashDrop;
    const reportEvidenceFailure = (message: string) => {
      setCashPhoto(null);
      setCashPhotoCaptureError(message);
      setToast({ id: `cd-photo-err-${Date.now()}`, message, kind: "danger" });
    };
    try {
      const capturedAt = capture?.capturedAt ?? new Date().toISOString();
      if (isShowcase || mobileRpc.supabase === null) {
        setCashPhoto({
          artifactId: `preview-cash-drop-${newIdempotencyKey()}`,
          routeRunId: activeRouteRunId,
          currency: liveCashDropCurrency,
          countedAmount: countedSar,
        });
        setToast({
          id: `cd-photo-${Date.now()}`,
          message: copy.envelopePhotoRegistered,
          kind: "success",
        });
        return;
      }
      if (capture === undefined || capture.base64.trim() === "") {
        reportEvidenceFailure(copy.envelopePhotoRequired);
        return;
      }
      const organizationId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id");
      if (organizationId === null) {
        reportEvidenceFailure(copy.evidenceContextMissing);
        return;
      }
      const bytes = decodeBase64ToArrayBuffer(capture.base64);
      const storageKey = buildMobileV2CashDropEvidenceStorageKey({
        organizationId,
        extension: capture.extension,
        uniqueId: newIdempotencyKey(),
      });
      const upload = await mobileRpc.supabase.storage
        .from(MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET)
        .upload(storageKey, bytes, {
          contentType: capture.mimeType,
          upsert: false,
        });
      if (upload.error !== null) throw upload.error;

      const registerResult = await getMobileV2SupabaseSchemaClient(mobileRpc.supabase, "api").rpc("register_mobile_artifact_v1", {
        p_artifact: {
          organization_id: organizationId,
          storage_bucket: MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET,
          storage_key: storageKey,
          mime_type: capture.mimeType,
          size_bytes: bytes.byteLength,
          source_system: "fieldops_mobile_v2",
          metadata: {
            app: "fieldops",
            surface: "mobile_v2_cash_drop",
            active_role: activeRole,
            route_run_id: activeRouteRunId,
            ...(collectingUnrecordedEvidence ? { route_stop_ids: unrecordedCashStopIds } : {}),
            ...(countedSar === null ? {} : {
              expected_amount: liveCashDropExpected,
              actual_amount: countedSar,
              variance_amount: countedSar - liveCashDropExpected,
            }),
            currency: liveCashDropCurrency,
            proof_type: "cash_drop_envelope",
            artifact_kind: "cash_drop_envelope",
            captured_at: capturedAt,
          },
        },
      });
      if (registerResult.error !== null) throw registerResult.error;
      const artifactId = resolveMobileV2ArtifactId(registerResult.data);
      if (artifactId === null) {
        reportEvidenceFailure(copy.evidenceRegistrationIncomplete);
        return;
      }
      setCashPhoto({
        artifactId,
        routeRunId: activeRouteRunId,
        currency: liveCashDropCurrency,
        countedAmount: countedSar,
      });
      setToast({
        id: `cd-photo-${Date.now()}`,
        message: copy.envelopePhotoRegistered,
        kind: "success",
      });
    } catch {
      reportEvidenceFailure(copy.evidenceRegistrationFailed);
    } finally {
      setCashPhotoCaptureBusy(false);
    }
  }, [
    activeRole,
    activeRouteRunId,
    cashCountedEffective,
    isShowcase,
    liveCashDropExpected,
    liveCashDropCurrency,
    liveHasUnrecordedCash,
    mobileRpc.policyContext,
    mobileRpc.supabase,
    strings.cashDrop,
    unrecordedCashStopIds,
  ]);

  const registerVehiclePhotoArtifact = React.useCallback(async (
    angleId: MobileV2VehicleAngleId,
    capture: MobileV2VehiclePhotoCapture,
  ): Promise<MobileV2PodCapturedArtifact> => {
    setVehiclePhotoCaptureError(null);
    const capturedAt = capture.capturedAt;
    if (isShowcase || mobileRpc.supabase === null) {
      return {
        artifactId: `preview-vehicle-${angleId}-${newIdempotencyKey()}`,
        kind: "photo",
        method: null,
        capturedAt,
        storageKey: `preview/vehicle-${angleId}.jpg`,
      };
    }
    const organizationId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id");
    if (organizationId === null) {
      throw new Error("Organization context is missing for vehicle photo capture.");
    }

    const bytes = decodeBase64ToArrayBuffer(capture.base64);
    const storageKey = buildMobileV2VehiclePhotoStorageKey({
      organizationId,
      angleId,
      uniqueId: newIdempotencyKey(),
    });
    const upload = await mobileRpc.supabase.storage
      .from(MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET)
      .upload(storageKey, bytes, {
        contentType: capture.mimeType,
        upsert: false,
      });
    if (upload.error !== null) throw upload.error;

    const registerResult = await getMobileV2SupabaseSchemaClient(mobileRpc.supabase, "api").rpc("register_mobile_artifact_v1", {
      p_artifact: {
        organization_id: organizationId,
        storage_bucket: MOBILE_V2_FIELDOPS_EVIDENCE_BUCKET,
        storage_key: storageKey,
        mime_type: capture.mimeType,
        size_bytes: bytes.byteLength,
        source_system: "fieldops_mobile_v2",
        metadata: {
          app: "fieldops",
          surface: "mobile_v2_vehicle_photos",
          active_role: activeRole,
          angle_id: angleId,
          artifact_kind: "photo",
          captured_at: capturedAt,
        },
      },
    });
    if (registerResult.error !== null) throw registerResult.error;
    const artifactId = resolveMobileV2ArtifactId(registerResult.data);
    if (artifactId === null) {
      throw new Error("Vehicle photo artifact registration did not return an artifact id.");
    }
    return {
      artifactId,
      kind: "photo",
      method: null,
      capturedAt,
      storageKey,
    };
  }, [activeRole, isShowcase, mobileRpc.policyContext, mobileRpc.supabase]);

  const handleCleaningPhotoCapture = React.useCallback(async (
    capture?: MobileV2CleaningPhotoCapture,
  ): Promise<void> => {
    setCleaningCaptureError(null);
    setCleaningReadbackError(null);
    setCleaningVerifiedReadback(null);
    if (capture === undefined) {
      if (isShowcase) {
        setCleaningPhotoArtifact((current) =>
          current === null
            ? {
                artifactId: `preview-cleaning-${newIdempotencyKey()}`,
                kind: "photo",
                method: null,
                capturedAt: new Date().toISOString(),
                storageKey: "preview/cleaning.jpg",
              }
            : null,
        );
        return;
      }
      setCleaningCaptureError(strings.cleaningScreen.captureRequired);
      return;
    }
    setCleaningPhotoRegistering(true);
    try {
      const artifact = await registerCleaningArtifact(capture);
      setCleaningPhotoArtifact(artifact);
      setToast({
        id: `cleaning-photo-${Date.now()}`,
        message: strings.cleaningScreen.photoRegistered,
        kind: "success",
      });
    } catch (error) {
      setCleaningCaptureError(
        formatMobileV2UserError(error, strings.rpcErrors.cleaningEvidenceFailed, strings.routeReadAccess.title),
      );
      throw error;
    } finally {
      setCleaningPhotoRegistering(false);
    }
  }, [isShowcase, registerCleaningArtifact, strings]);

  const handleSubmitCleaning = React.useCallback((): void => {
    setCleaningReadbackError(null);
    setCleaningVerifiedReadback(null);
    const checkedIds = Object.freeze([...cleaningCheckedIds]);
    if (checkedIds.length === 0) {
      setCleaningReadbackError(strings.cleaningScreen.selectItem);
      return;
    }
    const photoPath = cleaningPhotoArtifact?.storageKey ?? null;
    if (!isShowcase && (photoPath === null || photoPath.trim() === "")) {
      setCleaningReadbackError(strings.cleaningScreen.photoRequired);
      return;
    }
    recordCleaningMutation.mutate(
      {
        p_checked_ids: checkedIds,
        p_photo_path: photoPath ?? "preview/cleaning.jpg",
      },
      {
        onSuccess: async (write) => {
          setCleaningReadbackPending(true);
          try {
            const readback = await onboardingReadbackRpc.refetch();
            const latest = readback.data?.latestCleaning ?? null;
            if (
              !isShowcase &&
              !mobileV2CleaningMatchesWrite(latest, write, checkedIds)
            ) {
              setCleaningReadbackError(strings.cleaningScreen.readbackMismatch);
              setToast({
                id: `cleaning-readback-err-${Date.now()}`,
                message: strings.cleaningScreen.mismatchToast,
                kind: "danger",
              });
              return;
            }
            setCleaningVerifiedReadback(
              latest ?? {
                checkId: String(write.check_id ?? write.decision_log_id),
                checkedIds,
                itemCount: checkedIds.length,
                photoPath,
                state: typeof write.state === "string" ? write.state : "attested",
                decisionLogId: write.decision_log_id,
                correlationId: null,
                submittedAt: new Date().toISOString(),
              },
            );
            if (!isShowcase) setActiveTabId("mobile-pre-shift");
            setToast({
              id: `cleaning-${Date.now()}`,
              message: formatFieldOpsTemplate(selectFieldOpsPluralForm(strings.cleaningScreen, "itemsConfirmed", ctx.locale, checkedIds.length), { count: formatMobileV2Number(checkedIds.length, ctx.locale) }, ctx.locale),
              kind: "success",
            });
          } catch (error) {
            setCleaningReadbackError(
              formatMobileV2UserError(error, strings.damageHold.refreshFailed, strings.routeReadAccess.title),
            );
          } finally {
            setCleaningReadbackPending(false);
          }
        },
        onError: (error) => {
          if (isMobileV2WriteQueued(error)) {
            setCleaningReadbackError(null);
            setToast({
              id: `cleaning-queued-${Date.now()}`,
              message: strings.delivered.waitingToSend,
              kind: "info",
            });
            return;
          }
          setCleaningReadbackError(formatMobileV2UserError(error, strings.rpcErrors.cleaningFailed, strings.routeReadAccess.title));
          setToast({
            id: `cleaning-err-${Date.now()}`,
            message: formatMobileV2UserError(error, strings.rpcErrors.cleaningFailed, strings.routeReadAccess.title),
            kind: "danger",
          });
        },
      },
    );
  }, [
    cleaningCheckedIds,
    ctx.locale,
    cleaningPhotoArtifact?.storageKey,
    isShowcase,
    onboardingReadbackRpc,
    recordCleaningMutation,
    strings,
  ]);

  const handleSubmitKycDoc = React.useCallback(async (
    docKey: string,
    capture?: MobileV2KycDocumentCapture,
  ): Promise<void> => {
    setKycDocCaptureError(null);
    setKycBusyKey(docKey);
    try {
      if (capture === undefined && !isShowcase) {
        setKycDocCaptureError(strings.kycDocsScreen.captureRequired);
        setToast({
          id: `kyc-doc-camera-required-${Date.now()}`,
          message: strings.kycDocsScreen.captureRequired,
          kind: "warning",
        });
        return;
      }
      const artifact = capture === undefined
        ? {
            storageKey: `preview/kyc/${docKey}.jpg`,
          }
        : await registerKycDocumentArtifact(docKey, capture);
      const storagePath = artifact.storageKey;
      if (storagePath === null || storagePath === undefined || storagePath.trim() === "") {
        throw new Error("KYC document capture did not produce a storage path.");
      }
      const write = await submitKycDocMutation.mutateAsync({
        p_doc_key: docKey,
        p_storage_path: storagePath,
      });
      const readback = await onboardingReadbackRpc.refetch();
      const documents = readback.data?.documents ?? [];
      if (
        !isShowcase &&
        !mobileV2KycDocMatchesWrite(documents, write, docKey, storagePath)
      ) {
        setKycDocCaptureError(strings.kycDocsScreen.readbackMismatch);
        setToast({
          id: `kyc-doc-readback-err-${Date.now()}`,
          message: strings.kycDocsScreen.mismatchToast,
          kind: "danger",
        });
        return;
      }
      setToast({
        id: `kyc-doc-${Date.now()}`,
        message: strings.kycDocsScreen.documentConfirmed,
        kind: "success",
      });
    } catch (error) {
      if (isMobileV2WriteQueued(error)) {
        setKycDocCaptureError(null);
        setToast({
          id: `kyc-doc-queued-${Date.now()}`,
          message: strings.delivered.waitingToSend,
          kind: "info",
        });
        return;
      }
      const message = formatMobileV2UserError(error, strings.rpcErrors.documentFailed, strings.routeReadAccess.title);
      setKycDocCaptureError(message);
      setToast({
        id: `kyc-doc-err-${Date.now()}`,
        message,
        kind: "danger",
      });
      throw error;
    } finally {
      setKycBusyKey(null);
    }
  }, [
    isShowcase,
    onboardingReadbackRpc,
    registerKycDocumentArtifact,
    submitKycDocMutation,
    strings,
  ]);

  const handleIstimaraCapture = React.useCallback(async (
    capture?: MobileV2IstimaraCapture,
  ): Promise<void> => {
    setKycVehicleError(null);
    if (capture === undefined) {
      if (isShowcase) {
        setKycIstimaraArtifact({
          artifactId: `preview-istimara-${newIdempotencyKey()}`,
          kind: "identity",
          method: "id",
          capturedAt: new Date().toISOString(),
          storageKey: "preview/kyc/istimara.jpg",
        });
        return;
      }
      setKycVehicleError(strings.kycVehicleScreen.captureRequired);
      return;
    }
    setKycIstimaraRegistering(true);
    try {
      const artifact = await registerIstimaraArtifact(capture);
      setKycIstimaraArtifact(artifact);
      setToast({
        id: `istimara-${Date.now()}`,
        message: strings.kycVehicleScreen.photoRegistered,
        kind: "success",
      });
    } catch (error) {
      const message = formatMobileV2UserError(error, strings.rpcErrors.istimaraFailed, strings.routeReadAccess.title);
      setKycVehicleError(message);
      throw error;
    } finally {
      setKycIstimaraRegistering(false);
    }
  }, [isShowcase, registerIstimaraArtifact, strings]);

  const handleSubmitKycVehicle = React.useCallback((): void => {
    setKycVehicleError(null);
    if (
      kycVehicleUnchanged &&
      latestVehicleReadback.istimaraPath !== null &&
      latestVehicleReadback.istimaraPath.trim() !== ""
    ) {
      setActiveTabId("mobile-kyc-vehicle-photos");
      return;
    }
    const evidencePath = kycIstimaraArtifact?.storageKey ?? latestVehicleReadback?.istimaraPath ?? null;
    if (!isShowcase && (evidencePath === null || evidencePath.trim() === "")) {
      setKycVehicleError(strings.kycVehicleScreen.photoRequired);
      return;
    }
    // The server stores trimmed values, and the confirmation compares them.
    const submittedPlate = kycVehiclePlate.trim();
    const submittedVin = kycVehicleVin.trim();
    const submittedYear = kycVehicleYear.trim();
    const submittedModel = kycVehicleModel.trim();
    setKycVehicleReadbackPending(true);
    submitKycVehicleMutation.mutate(
      {
        p_plate: submittedPlate,
        p_vin: submittedVin,
        p_year: submittedYear,
        p_model: submittedModel,
        p_istimara_path: evidencePath ?? "preview/kyc/istimara.jpg",
      },
      {
        onSuccess: async (write) => {
          try {
            const readback = await onboardingReadbackRpc.refetch();
            const latest = readback.data?.latestVehicle ?? null;
            if (
              !isShowcase &&
              !mobileV2KycVehicleMatchesWrite(
                latest,
                write,
                {
                  plate: submittedPlate,
                  vin: submittedVin,
                  year: submittedYear,
                  model: submittedModel,
                  istimaraPath: evidencePath,
                },
              )
            ) {
              setKycVehicleError(strings.kycVehicleScreen.readbackMismatch);
              setToast({
                id: `kyc-vehicle-readback-err-${Date.now()}`,
                message: strings.kycVehicleScreen.mismatchToast,
                kind: "danger",
              });
              return;
            }
            setKycIstimaraArtifact(null);
            if (!isShowcase) {
              setKycVehiclePlate(null);
              setKycVehicleVin(null);
              setKycVehicleYear(null);
              setKycVehicleModel(null);
              setActiveTabId("mobile-kyc-vehicle-photos");
            }
            setToast({
              id: `kyc-vehicle-${Date.now()}`,
              message: strings.kycVehicleScreen.registrationConfirmed,
              kind: "success",
            });
          } catch (error) {
            setKycVehicleError(
              formatMobileV2UserError(error, strings.damageHold.refreshFailed, strings.routeReadAccess.title),
            );
          } finally {
            setKycVehicleReadbackPending(false);
          }
        },
        onError: (error) => {
          setKycVehicleReadbackPending(false);
          if (isMobileV2WriteQueued(error)) {
            setKycVehicleError(null);
            setToast({
              id: `kyc-vehicle-queued-${Date.now()}`,
              message: strings.delivered.waitingToSend,
              kind: "info",
            });
            return;
          }
          setKycVehicleError(formatMobileV2UserError(error, strings.rpcErrors.vehicleFailed, strings.routeReadAccess.title));
          setToast({
            id: `kyc-vehicle-err-${Date.now()}`,
            message: formatMobileV2UserError(error, strings.rpcErrors.vehicleFailed, strings.routeReadAccess.title),
            kind: "danger",
          });
        },
      },
    );
  }, [
    isShowcase,
    kycIstimaraArtifact,
    kycVehicleModel,
    kycVehiclePlate,
    kycVehicleUnchanged,
    kycVehicleVin,
    kycVehicleYear,
    latestVehicleReadback,
    onboardingReadbackRpc,
    submitKycVehicleMutation,
    strings,
  ]);

  const handleVehiclePhotoCapture = React.useCallback(async (
    angleId: MobileV2VehicleAngleId,
    capture?: MobileV2VehiclePhotoCapture,
  ): Promise<void> => {
    setVehiclePhotoCaptureError(null);
    setVehiclePhotosReadbackError(null);
    setVehiclePhotosVerifiedReadback(null);
    if (capture === undefined) {
      if (isShowcase) {
        setVehiclePhotoArtifacts((current) => ({
          ...current,
          [angleId]: {
            artifactId: `preview-vehicle-${angleId}-${newIdempotencyKey()}`,
            kind: "photo",
            method: null,
            capturedAt: new Date().toISOString(),
            storageKey: `preview/vehicle-${angleId}.jpg`,
          },
        }));
        return;
      }
      setVehiclePhotoCaptureError(strings.kycVehiclePhotosScreen.captureRequired);
      return;
    }
    setVehiclePhotoBusyAngleId(angleId);
    try {
      const artifact = await registerVehiclePhotoArtifact(angleId, capture);
      setVehiclePhotoArtifacts((current) => ({ ...current, [angleId]: artifact }));
      setToast({
        id: `vehicle-photo-${angleId}-${Date.now()}`,
        message: formatFieldOpsTemplate(strings.kycVehiclePhotosScreen.photoRegistered, {
          angle: liveVehicleAngles.find((angle) => angle.id === angleId)?.label ?? "",
        }, ctx.locale),
        kind: "success",
      });
    } catch (error) {
      setVehiclePhotoCaptureError(
        formatMobileV2UserError(error, strings.rpcErrors.vehiclePhotoFailed, strings.routeReadAccess.title),
      );
      throw error;
    } finally {
      setVehiclePhotoBusyAngleId(null);
    }
  }, [ctx.locale, isShowcase, liveVehicleAngles, registerVehiclePhotoArtifact, strings]);

  const handleSubmitVehiclePhotos = React.useCallback((): void => {
    setVehiclePhotosReadbackError(null);
    setVehiclePhotosVerifiedReadback(null);
    const requiredAngles = liveVehicleAngles.map((angle) => angle.id);
    const existingPaths = latestVehiclePhotoReadback?.state === "rejected"
      ? {}
      : latestVehiclePhotoReadback?.anglePaths ?? {};
    const anglePaths = requiredAngles.reduce<Record<string, string>>((acc, angle) => {
      const capturedPath = vehiclePhotoArtifacts[angle]?.storageKey;
      const existingPath = existingPaths[angle];
      if (capturedPath !== null && capturedPath !== undefined && capturedPath.trim() !== "") {
        acc[angle] = capturedPath;
      } else if (existingPath !== undefined && existingPath.trim() !== "") {
        acc[angle] = existingPath;
      }
      return acc;
    }, {});
    const missing = liveVehicleAngles
      .filter((angle) => anglePaths[angle.id] === undefined)
      .map((angle) => angle.label);
    if (missing.length > 0) {
      setVehiclePhotosReadbackError(strings.vehiclePhotos.missingAngles.replace("{list}", () => formatFieldOpsList(missing, strings)));
      return;
    }
    submitVehiclePhotosMutation.mutate(
      { p_angle_paths: anglePaths },
      {
        onSuccess: async (write) => {
          setVehiclePhotosReadbackPending(true);
          try {
            const readback = await onboardingReadbackRpc.refetch();
            const latest = readback.data?.latestVehiclePhotos ?? null;
            if (
              !isShowcase &&
              !mobileV2VehiclePhotosMatchWrite(latest, write, requiredAngles, anglePaths)
            ) {
              setVehiclePhotosReadbackError(strings.kycVehiclePhotosScreen.readbackMismatch);
              setToast({
                id: `vehicle-photos-readback-err-${Date.now()}`,
                message: strings.kycVehiclePhotosScreen.mismatchToast,
                kind: "danger",
              });
              return;
            }
            setVehiclePhotosVerifiedReadback(
              latest ?? {
                photoSetId: String(write.photo_set_id ?? write.decision_log_id),
                anglePaths,
                capturedAngleIds: requiredAngles,
                photoCount: requiredAngles.length,
                state: typeof write.state === "string" ? write.state : "submitted",
                decisionLogId: write.decision_log_id,
                correlationId: null,
                submittedAt: new Date().toISOString(),
              },
            );
            if (!isShowcase) {
              setVehiclePhotoArtifacts({});
              setActiveTabId("mobile-cleaning");
            }
            setToast({
              id: `vehicle-photos-${Date.now()}`,
              message: strings.kycVehiclePhotosScreen.photosConfirmed,
              kind: "success",
            });
          } catch (error) {
            setVehiclePhotosReadbackError(
              formatMobileV2UserError(error, strings.damageHold.refreshFailed, strings.routeReadAccess.title),
            );
          } finally {
            setVehiclePhotosReadbackPending(false);
          }
        },
        onError: (error) => {
          if (isMobileV2WriteQueued(error)) {
            setVehiclePhotosReadbackError(null);
            setToast({
              id: `vehicle-photos-queued-${Date.now()}`,
              message: strings.delivered.waitingToSend,
              kind: "info",
            });
            return;
          }
          setVehiclePhotosReadbackError(formatMobileV2UserError(error, strings.rpcErrors.vehiclePhotosFailed, strings.routeReadAccess.title));
          setToast({
            id: `vehicle-photos-err-${Date.now()}`,
            message: formatMobileV2UserError(error, strings.rpcErrors.vehiclePhotosFailed, strings.routeReadAccess.title),
            kind: "danger",
          });
        },
      },
    );
  }, [
    isShowcase,
    latestVehiclePhotoReadback?.anglePaths,
    latestVehiclePhotoReadback?.state,
    liveVehicleAngles,
    onboardingReadbackRpc,
    strings,
    submitVehiclePhotosMutation,
    vehiclePhotoArtifacts,
  ]);

  const handleStartPreShift = React.useCallback((): void => {
    setPreShiftReadbackError(null);
    setPreShiftVerifiedReadback(null);
    const shiftId = preShiftShiftId;
    if (shiftId === null) {
      setPreShiftReadbackError(strings.preShiftGateScreen.shiftNeeded);
      return;
    }
    const healthAsked = livePreShiftCadence?.healthAttestation ?? true;
    const healthOk = !healthAsked || preShiftHealthOk;
    const checkedItemIds = preShiftChecks.checkedIds;
    passPreShiftGateMutation.mutate(
      {
        p_shift_id: shiftId,
        p_health_ok: healthAsked ? preShiftHealthOk : null,
        p_checked_item_ids: checkedItemIds,
      },
      {
        onSuccess: async (write) => {
          setPreShiftReadbackPending(true);
          try {
            const readback = await onboardingReadbackRpc.refetch();
            const latest = readback.data?.latestPreShift ?? null;
            if (
              !isShowcase &&
              !mobileV2PreShiftMatchesWrite(latest, write, shiftId, healthOk, checkedItemIds)
            ) {
              setPreShiftReadbackError(strings.preShiftGateScreen.readbackMismatch);
              setToast({
                id: `pre-shift-readback-err-${Date.now()}`,
                message: strings.preShiftGateScreen.mismatchToast,
                kind: "danger",
              });
              return;
            }
            setPreShiftVerifiedReadback(
              latest ?? {
                passId: String(write.pass_id ?? write.decision_log_id),
                shiftId,
                healthOk,
                state: typeof write.state === "string" ? write.state : "cleared",
                decisionLogId: write.decision_log_id,
                correlationId: null,
                submittedAt: new Date().toISOString(),
              },
            );
            setToast({
              id: `pre-shift-${Date.now()}`,
              message: strings.preShiftGateScreen.checksConfirmed,
              kind: "success",
            });
          } catch (error) {
            setPreShiftReadbackError(
              formatMobileV2UserError(error, strings.damageHold.refreshFailed, strings.routeReadAccess.title),
            );
          } finally {
            setPreShiftReadbackPending(false);
          }
        },
        onError: (error) => {
          if (isMobileV2WriteQueued(error)) {
            setPreShiftReadbackError(null);
            setToast({
              id: `pre-shift-queued-${Date.now()}`,
              message: strings.delivered.waitingToSend,
              kind: "info",
            });
            return;
          }
          setPreShiftReadbackError(formatMobileV2UserError(error, strings.rpcErrors.preShiftFailed, strings.routeReadAccess.title));
          setToast({
            id: `pre-shift-err-${Date.now()}`,
            message: formatMobileV2UserError(error, strings.rpcErrors.preShiftFailed, strings.routeReadAccess.title),
            kind: "danger",
          });
        },
      },
    );
  }, [
    isShowcase,
    onboardingReadbackRpc,
    livePreShiftCadence?.healthAttestation,
    passPreShiftGateMutation,
    strings,
    preShiftChecks.checkedIds,
    preShiftHealthOk,
    preShiftShiftId,
  ]);

  const handleOpenPreShiftBlocker = React.useCallback((blocker: MobileV2PreShiftBlocker): void => {
    const target = resolveMobileV2NavigationTargetId({
      id: blocker.route ?? blocker.id,
      label: blocker.title,
    });
    if (
      target === "mobile-cleaning"
      || target === "mobile-more"
      || target === "mobile-kyc-id"
      || target === "mobile-kyc-vehicle"
      || target === "mobile-kyc-vehicle-photos"
      || target === "mobile-pre-shift"
      || target === "mobile-pre-shift-checklist"
    ) {
      setActiveTabId(target);
      return;
    }
    setToast({
      id: `pre-shift-blocker-${Date.now()}`,
      message: formatFieldOpsTemplate(strings.shell.actionUnavailable, { action: blocker.title }, ctx.locale),
      kind: "warning",
    });
  }, [ctx.locale, strings.shell.actionUnavailable]);

  const driverShiftReadinessAllowsStart = mobileV2DriverShiftReadinessAllowsStart(
    onboardingReadbackRpc.data?.requirements,
    activeRouteRunId !== null,
  );
  const moreDriverShift = React.useMemo<MobileV2DriverShiftPanel | undefined>(() => {
    if (props.driverShift === undefined) return undefined;
    if (props.driverShift.activeOpsSessionId !== null || driverShiftReadinessAllowsStart) return props.driverShift;
    const readinessLabel = getMobileV2SessionMessage(strings.more, "pre_shift_blocked");
    return {
      ...props.driverShift,
      errorCode: null,
      readinessLabel,
      onStartShift: () => {
        setPreShiftReadbackError(readinessLabel);
        setActiveTabId("mobile-pre-shift");
        setToast({
          id: `driver-shift-readiness-${Date.now()}`,
          message: readinessLabel,
          kind: "warning",
        });
      },
    };
  }, [driverShiftReadinessAllowsStart, props.driverShift, strings.more]);

  // Incident type registry is resolved via mobile_incident_policy; the
  // fixture is the preview/offline fallback only (B1 / I2).
  const incidentTypesRpc = useFieldopsIncidentTypesRpc({
    fallback: MOBILE_V2_PREVIEW_INCIDENT_TYPES,
  });
  const incidentTypes = incidentTypesRpc.data ?? EMPTY_MOBILE_V2_INCIDENT_TYPES;
  const [incidentReadbackPending, setIncidentReadbackPending] = React.useState(false);
  const [incidentReadbackError, setIncidentReadbackError] = React.useState<string | null>(null);
  const [incidentVerifiedReadback, setIncidentVerifiedReadback] =
    React.useState<MobileV2IncidentReadback | null>(null);
  const incidentCacheStore = props.incidentCacheStore ?? null;
  const isStopIncidentSheet = !isShowcase && isMobileV2PersistedUuid(incidentStopId);
  const stopIncidentController = useMobileV2StopIncidentController({
    isShowcase,
    supabase: mobileRpc.supabase,
    activeRole,
    cacheStore: incidentCacheStore,
    online,
    activeTabId,
    activeStopId,
    incidentStopId,
    incidentSheetOpen,
  });
  const activeIncidentTypes = isStopIncidentSheet
    ? stopIncidentController.stopIncidentTypes
    : incidentTypes;
  // #1963: load the caller's latest saved incident whenever the standalone sheet is open in live mode.
  const latestIncidentRpc = useFieldopsLatestIncidentRpc({
    enabled: !isShowcase && incidentSheetOpen && !isStopIncidentSheet,
  });
  const openIncidentSheet = React.useCallback((stopId: string | null = null): void => {
    setIncidentStopId(stopId);
    setIncidentTypeId(null);
    setIncidentPhoto(false);
    setIncidentEvidenceArtifacts([]);
    setIncidentCaptureBusy(false);
    setIncidentCaptureError(null);
    setIncidentStatement("");
    setIncidentReadbackError(null);
    setIncidentVerifiedReadback(null);
    setIncidentSheetOpen(true);
  }, []);
  const handleIncidentPhotoCapture = React.useCallback(async (
    capture?: MobileV2IncidentPhotoCapture,
  ): Promise<void> => {
    setIncidentCaptureError(null);
    setIncidentReadbackError(null);
    if (incidentEvidenceArtifacts.length >= MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS) {
      setIncidentCaptureError(
        strings.incident.evidenceLimitReached.replace(
          "{max}",
          () => formatMobileV2Number(MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS, ctx.locale),
        ),
      );
      return;
    }
    if (isShowcase || mobileRpc.supabase === null) {
      if (capture === undefined) {
        setIncidentPhoto((prev) => !prev);
        setIncidentEvidenceArtifacts((prev) =>
          prev.length > 0
            ? []
            : [
                {
                  artifactId: `preview-incident-${newIdempotencyKey()}`,
                  storageKey: "preview/incident.jpg",
                  mimeType: "image/jpeg",
                  capturedAt: new Date().toISOString(),
                },
              ],
        );
        return;
      }
      setIncidentPhoto(true);
      setIncidentEvidenceArtifacts((prev) => [
        ...prev,
        {
          artifactId: `preview-incident-${newIdempotencyKey()}`,
          storageKey: "preview/incident.jpg",
          mimeType: capture.mimeType,
          capturedAt: capture.capturedAt,
        },
      ]);
      return;
    }
    if (capture === undefined || capture.base64.trim() === "") {
      setIncidentCaptureError(strings.incident.cameraRequired);
      return;
    }
    const organizationId =
      readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id") ??
      readOrganizationIdFromCompletionScope(stopIncidentController.scope);
    if (organizationId === null) {
      setIncidentCaptureError(strings.incident.photoRegisterFailed);
      return;
    }
    const subjectId =
      stopIncidentController.targetStopId ??
      stopIncidentController.scope?.actor ??
      "incident";
    setIncidentCaptureBusy(true);
    try {
      const artifact = await uploadAndRegisterMobileV2IncidentPhoto({
        supabase: mobileRpc.supabase,
        organizationId,
        subjectId,
        activeRole,
        capture,
        routeStopId: stopIncidentController.targetStopId,
        sourceTaskId: stopIncidentController.sourceTask?.id ?? null,
      });
      setIncidentEvidenceArtifacts((prev) => [...prev, artifact]);
      setIncidentPhoto(true);
      setToast({
        id: `inc-photo-${Date.now()}`,
        message: strings.incident.photoRegistered,
        kind: "success",
      });
    } catch (error) {
      setIncidentCaptureError(strings.incident.photoRegisterFailed);
      throw error;
    } finally {
      setIncidentCaptureBusy(false);
    }
  }, [
    activeRole,
    ctx.locale,
    incidentEvidenceArtifacts.length,
    isShowcase,
    mobileRpc.policyContext,
    mobileRpc.supabase,
    stopIncidentController.scope,
    stopIncidentController.sourceTask?.id,
    stopIncidentController.targetStopId,
    strings.incident,
  ]);
  const handleRemoveIncidentEvidence = React.useCallback((artifactId: string): void => {
    setIncidentEvidenceArtifacts((prev) => {
      const next = prev.filter((item) => item.artifactId !== artifactId);
      setIncidentPhoto(next.length > 0);
      return next;
    });
    setIncidentCaptureError(null);
  }, []);
  const visibleLatestIncident = isShowcase || isStopIncidentSheet
    ? null
    : incidentReadbackError !== null || submitIncidentMutation.isPending || incidentReadbackPending
      ? null
      : (incidentVerifiedReadback ?? (latestIncidentRpc.isError ? null : latestIncidentRpc.data ?? null));
  const handleActiveRoleChange = React.useCallback(
    (role: string): void => {
      const nextRole = normalizeMobileV2Role(role);
      if (nextRole === null || !availableRoles.includes(nextRole)) {
        setToast({
          id: `role-denied-${Date.now()}`,
          message: strings.more.roleNotAssigned,
          kind: "warning",
        });
        return;
      }
      if (isShowcase) {
        setActiveRole(nextRole);
        props.onActiveRoleChange?.(nextRole);
        setToast({
          id: `role-${Date.now()}`,
          message: formatFieldOpsRoleSwitched(nextRole, localeCode),
          kind: "info",
        });
        return;
      }
      setActiveRoleMutation.mutate(nextRole, {
        onSuccess: (envelope) => {
          setActiveRole(envelope.activeRole);
          props.onActiveRoleChange?.(envelope.activeRole);
          // A successful role write is an authoritative active-role readback.
          // Mark the shared gate settled immediately so role-scoped queries
          // can refetch in the same render cycle as the selected role.
          props.onActiveRoleResolved?.(true);
          void activeRoleQuery.refetch();
          void navigationRpc.refetch();
          void tasksRpc.refetch();
          void routeRpc.refetch();
          // A role write does not always change the query key. In particular,
          // a rider can select rider again after boot already loaded the rider
          // pickup list. Refresh the pickup read explicitly so the role-write
          // contract always produces a settled role-scoped pickup read.
          void pickupsRpc.refetch();
          setToast({
            id: `role-${Date.now()}`,
            message: formatFieldOpsRoleSwitched(envelope.activeRole, localeCode),
            kind: "info",
          });
        },
        onError: (error) => {
          setToast({
            id: `role-error-${Date.now()}`,
            message: formatMobileV2UserError(error, strings.more.roleSwitchFailed),
            kind: "warning",
          });
        },
      });
    },
    [
      activeRoleQuery,
      availableRoles,
      isShowcase,
      localeCode,
      navigationRpc,
      props,
      routeRpc,
      pickupsRpc,
      setActiveRoleMutation,
      strings.more,
      tasksRpc,
    ],
  );

  React.useEffect(() => {
    const nextTabId = resolveMobileV2ActiveTabOrDefault(activeTabId, visibleRoutingItems);
    if (nextTabId !== activeTabId) setActiveTabId(nextTabId);
  }, [activeTabId, visibleRoutingItems]);

  const selectTab = React.useCallback(
    (item: MobileV2NavigationItem) => {
      const nextTabId = resolveMobileV2NavigationTargetId(item);
      if (nextTabId === activeTabId) return;
      // #1093: the shell heading announces the destination; navigation raises no toast.
      startTabTransition(() => setActiveTabId(nextTabId));
    },
    [activeTabId, startTabTransition],
  );

  const onPressTab = React.useCallback(
    (item: MobileV2NavigationItem) => {
      selectTab(item);
    },
    [selectTab],
  );

  const drivingLocked = drivingLock.locked;

  const contactlessTenantId = readMobileV2PolicyContextId(mobileRpc.policyContext, "organization_id");
  const contactlessUserId = readMobileV2PolicyContextId(mobileRpc.policyContext, "user_id");
  const contactlessPodDeliveryActive =
    !isShowcase &&
    activeTabId === "mobile-pod" &&
    online &&
    !drivingLocked &&
    isMobileV2PersistedUuid(activeStopId) &&
    activeStopTerminalState === null &&
    (stopDetailRpc.data?.stopKind ?? stopDetailRpc.data?.stopType) === "delivery";
  const contactlessTaskIdQuery = useQuery<string | null>({
    queryKey: ["mobile-v2", "contactless-signing-task", contactlessTenantId, contactlessUserId, activeStopId],
    enabled:
      contactlessPodDeliveryActive &&
      mobileRpc.supabase !== null &&
      contactlessTenantId !== null &&
      contactlessUserId !== null,
    retry: false,
    queryFn: async () => {
      if (mobileRpc.supabase === null || contactlessUserId === null) return null;
      return resolveContactlessSigningTaskId(mobileRpc.supabase, activeStopId, contactlessUserId);
    },
  });
  const contactlessSigning = useContactlessSigning({
    client: mobileRpc.supabase,
    online,
    drivingModeLocked: drivingLocked,
    active: contactlessPodDeliveryActive,
    userId: contactlessUserId,
    tenantId: contactlessTenantId,
    taskId: contactlessTaskIdQuery.data ?? null,
    strings: strings.customerSigning,
  });

  const accountHeader = isMobileV2AccountTab(activeTabId) ? mobileV2AccountHeader(activeTabId, ctx.locale, activeRole) : null;
  const routeReadErrors: Readonly<Record<string, unknown>> = {
    "mobile-tasks": tasksRpc.error,
    "mobile-today": routeRpc.error,
    "mobile-route": routeRpc.error,
    "mobile-map": routeRpc.error,
    "mobile-cod-ledger": routeRpc.error,
    "mobile-stop": stopDetailRpc.error,
    "mobile-pod": stopDetailRpc.error,
    "mobile-pickups": pickupsRpc.error,
    "mobile-pickup-detail": pickupsRpc.error,
    "mobile-trips": tripsRpc.error,
    "mobile-trip-detail": tripsRpc.error,
    "mobile-trip-nav": tripsRpc.error,
  };
  const [inboxReturnTabId, setInboxReturnTabId] = React.useState("mobile-more");
  const comms = useMobileV2DriverComms({
    theme: ctx.theme,
    locale: ctx.locale,
    timeZone: props.timeZone,
    online,
    opsSessionId: props.driverShift?.activeOpsSessionId ?? null,
    onOpenInbox: () => {
      setInboxReturnTabId(activeTabId);
      setActiveTabId("mobile-inbox");
    },
    onCallPhone: (phone) =>
      runIntent(() => openMobileV2Call(phone), {
        success: strings.supportSheet.calling,
        missing: strings.supportSheet.callFailed,
      }),
    onToast: (message, kind) => setToast({ id: `comms-${Date.now()}`, message, kind }),
  });
  const gatedTabAccess = resolveMobileV2GatedTabAccess(activeTabId, {
    navigationSettled: navigationRpc.data !== undefined,
    cashDropAccessEnabled,
    walletAccessEnabled,
  });
  const routeReadDenied = isMobileV2RpcAccessDenied(routeReadErrors[activeTabId])
    || gatedTabAccess === "denied";
  const routeReadAccess = getStrings(resolveLocaleCode(ctx.locale)).routeReadAccess;
  // #1760: header numbers use the raw display locale, so ar-AE keeps Latin digits.
  const headerNumber = (value: number): string => formatMobileV2Number(value, ctx.locale);
  const hubTrip = liveTrips.find((tr) => tr.id === activeTripId) ?? liveTrips[0] ?? null;
  const hub = useMobileV2Hub({
    theme: ctx.theme,
    locale: ctx.locale,
    strings,
    activeTabId,
    setActiveTabId,
    sortation: sortationRpc,
    trip: hubTrip,
    refetchTrips: tripsRpc.refetch,
    routeRunId: routeRpc.data?.routeRunId ?? null,
    sortEnabled: isLoaderActionEnabled(loaderPolicy, "sort"),
    hasUnsentScans: !isShowcase && loaderScans.some((scan) => !isMobileV2LoaderReadbackScanEntry(scan)),
    deviceId: registeredDeviceId,
    online,
    clearScans: () => setLoaderScans([]),
    setScanAction: setLoaderActionKey,
    notify: (message, kind) => setToast({ id: `hub-${Date.now()}`, message, kind }),
  });
  const outboxCount = pickupHandoffSheet || pickupFailureComposerSheet
    ? formatFieldOpsTemplate(strings.composer.outboxCount, { count: headerNumber(queueCount) }, ctx.locale)
    : null;
  const headerStep = (step: number, label: string): string =>
    (label === "" ? strings.header.stepOnly : strings.header.stepSub).replace("{step}", () => headerNumber(step)).replace("{steps}", () => headerNumber(4)).replace("{label}", () => label);

  const podFullScreen = activeTabId === "mobile-pod" && !routeReadDenied && stopDetailRpc.data !== undefined
    && (showDelivered || podReadbackPending || !isMobileV2StopClosedState(resolveMobileV2StopCloseoutState(liveStop.closeout, activeStopTerminalState)));

  // After every hook: these states come and go while the shell stays mounted.
  if (drivingLocked) {
    const nextStop = routeRpc.data?.today.activeStop ?? null;
    const nextRow = routeRows.find((row) => row.id === nextStop?.id);
    return (
      <MobileV2DrivingLockScreen
        theme={ctx.theme}
        locale={ctx.locale}
        currentSpeedKph={drivingLock.speedKph}
        thresholdKph={drivingLock.thresholdKph}
        nextStop={resolveMobileV2DrivingLockNextStop(routeRpc.data, ctx.locale)}
        mapStops={routeRows.map((row) => ({ ...row, active: row.id === nextStop?.id }))}
        onNavigate={() =>
          runIntent(
            () =>
              nextRow?.latitude != null && nextRow.longitude != null
                ? openMobileV2Url(buildMobileV2MapsUrlFromCoords(nextRow.latitude, nextRow.longitude))
                : openMobileV2Maps(nextStop?.address),
            { success: strings.shell.openingNavigation, missing: strings.stop.noAddress },
          )
        }
        onSafetyBypass={() => {
          const { speedKph, thresholdKph } = drivingLock;
          drivingLock.bypass();
          void logRouteIntentEvent({
            event_type: "mobile_driving_lock_bypass",
            captured_at: new Date().toISOString(),
            metadata: { app: "fieldops", platform: Platform.OS, speed_kph: speedKph, threshold_kph: thresholdKph, route_run_id: activeRouteRunId },
          })
            .then((readback) => readback.status !== "retryable_failure" || isShowcase, () => false)
            .then((recorded) => setToast({
              id: `bypass-${Date.now()}`,
              message: recorded ? strings.drivingLockScreen.bypassRecorded : strings.drivingLockScreen.bypassNotRecorded,
              kind: "warning",
            }));
        }}
      />
    );
  }

  // Only a settled server read asks; the role it saves answers it for every later sign-in.
  if (
    !isShowcase && activeRoleQuery.isPlaceholderData === false && !setActiveRoleMutation.isSuccess
    && mobileV2NeedsRoleChoice(activeRoleEnvelope)
  ) {
    return (
      <FxFrame theme={ctx.theme}>
        <MobileV2RoleGate
          theme={ctx.theme}
          locale={ctx.locale}
          roles={availableRoles}
          name={profile.name}
          badge={profile.badge}
          busy={setActiveRoleMutation.isPending}
          errorMessage={setActiveRoleMutation.isError
            ? formatMobileV2UserError(setActiveRoleMutation.error, strings.more.roleSwitchFailed)
            : null}
          onChoose={handleActiveRoleChange}
          onSignOut={handleSignOut}
        />
      </FxFrame>
    );
  }

  const openTrip = findOpenTrip();
  const scanBayLabel = hub.scanBay ?? liveLoaderToday.bay;

  return (
    <>
      <ScreenShell
        // The POD wizard renders its own per-step app-bar — suppress the
        // shell's bar on that tab so two headers do not stack.
        hideAppBar={podFullScreen}
        hideTabs={podFullScreen}
        title={
          routeReadDenied ? routeReadAccess.title : accountHeader !== null ? accountHeader.title : hub.screen !== null ? hub.screen.title : activeTabId === "mobile-stop"
            ? // Design ScrStopDetail (flow-route.jsx:318) titles the app
              // bar `Stop <seq> of <total>` (e.g. "Stop 3 of 12"). The
              // sequence + route total are resolver-driven (liveStop.seq +
              // routeTotalStops), never hardcoded.
              stopDetailRpc.data === undefined ? "" : formatMobileV2StopHeader(liveStop, routeTotalStops, ctx.locale).title
            : activeTabId === "mobile-pod"
              ? stopDetailRpc.data === undefined
                ? ""
                : strings.shell.screenTitles.pod.replace("{code}", () => liveStop.trackingCode)
              : activeTabId === "mobile-loader-scan" || activeTabId === "mobile-scan"
                ? resolveMobileV2ScanTitle(activeRole, strings)
                : activeTabId === "mobile-route"
                  ? getMobileV2RouteViewName(routeActiveView.id, routeActiveView.name, strings)
                  : activeTabId === "mobile-map"
                    ? strings.shell.screenTitles.liveRoute
                    : activeTabId === "mobile-pickups"
                      ? strings.shell.screenTitles.pickups
                      : activeTabId === "mobile-pickup-detail"
                        ? (livePickups.find((p) => p.id === activePickupId)?.merchant ?? strings.shell.screenTitles.pickup)
                        : activeTabId === "mobile-trips"
                          ? strings.shell.screenTitles.trips
                          : activeTabId === "mobile-trip-detail"
                            ? (openTrip === undefined ? strings.shell.screenTitles.trip : formatMobileV2TripLeg(openTrip, strings, ctx.locale))
                            : activeTabId === "mobile-sortation"
                              ? strings.shell.screenTitles.sortation
                              : activeTabId === "mobile-lookup"
                                ? strings.shell.screenTitles.trackShipment
                                : activeTabId === "mobile-today"
                                  ? (profile.name.length === 0
                                      ? ""
                                      : strings.shell.screenTitles.greeting.replace("{name}", () => profile.name.split(" ")[0] ?? profile.name))
                                  : activeTabId === "mobile-pre-shift"
                                    ? strings.shell.screenTitles.preShift
                                    : activeTabId === "mobile-pre-shift-checklist"
                                    ? strings.checklistScreen.title
                                    : activeTabId === "mobile-cleaning"
                                      ? strings.shell.screenTitles.cleaning
                                      : activeTabId === "mobile-kyc-id"
                                        ? strings.shell.screenTitles.kycId
                                        : activeTabId === "mobile-kyc-vehicle"
                                          ? strings.selfKyc.vehicle_registration
                                          : activeTabId === "mobile-kyc-vehicle-photos"
                                            ? strings.selfKyc.vehicle_photos
                                            : activeTabId === "mobile-wallet"
                                              ? strings.shell.screenTitles.wallet
                                              : activeTabId === "mobile-returns"
                                                ? strings.shell.screenTitles.returns
                                                : activeTabId === "mobile-hub-pickup"
                                                  ? strings.shell.screenTitles.hubPickup
                                                  : activeTabId === "mobile-hold"
                                                    ? strings.shell.screenTitles.hold
                                                    : activeTabId === "mobile-cash-drop"
                                                      ? strings.shell.screenTitles.cashDrop
                                                      : activeTabId === "mobile-cod-ledger"
                                                        ? strings.shell.screenTitles.codLedger
                                                        : activeTabId === "mobile-settlements"
                                                          ? strings.settlements.title
                                                          : activeTabId === "mobile-eor"
                                                            ? strings.shell.screenTitles.eor
                                                            : activeTabId === "mobile-trip-nav"
                                                              ? (openTrip === undefined ? strings.shell.screenTitles.liveNav : formatFieldOpsTemplate(strings.tripNav.title, { destination: openTrip.dest.name }, ctx.locale))
                                                              : activeTabId === "mobile-outbox"
                                                                ? strings.outbox.title
                                                                : activeTabId === "mobile-inbox"
                                                                  ? strings.inboxScreen.title
                                                                : activeTabId === "mobile-more"
                                                                  ? strings.more.title
                                                                  // F1: loader / rider / supervisor home tabs.
                                                                  : activeTabId === "mobile-loader-today"
                                                                    ? strings.shell.screenTitles.greeting.replace("{name}", () => liveLoaderToday.greetingName)
                                                                    : activeTabId === "mobile-rider-today"
                                                                      ? (riderTodayRpc.data === undefined
                                                                          ? ""
                                                                          : strings.shell.screenTitles.greeting.replace("{name}", () => liveRiderToday.greetingName))
                                                                      : activeTabId === "mobile-supervisor-today"
                                                                        ? strings.supervisorQueue.title
                                                                        // Design ScrTasks (flow-tasks.jsx:486-490) renders the
                                                                        // ACTIVE task-view name in the app bar (F8/F10): the
                                                                        // emoji + name are the saved-view picker; titleEmoji +
                                                                        // onTitlePress below open the Saved Views sheet.
                                                                        : getMobileV2TaskViewName(tasksActiveView.id, tasksActiveView.name, strings)
        }
        // Tasks and Route: the whole title opens the Saved views sheet.
        titleDropdown={
          activeTabId === "mobile-tasks" || activeTabId === "mobile-route"
        }
        onTitlePress={
          activeTabId === "mobile-tasks"
            ? () => setTasksSheet("views")
            : activeTabId === "mobile-route"
              ? () => setRouteSheet("views")
              : undefined
        }
        sub={
          routeReadDenied ? undefined : accountHeader !== null ? accountHeader.sub : hub.screen !== null ? hub.screen.sub : activeTabId === "mobile-stop" && stopDetailRpc.data !== undefined
            ? // Design ScrStopDetail subtitle (flow-route.jsx:318):
              // `SLA <window> · <eta>` where the eta segment reads
              // "arrives in <n>m" while en route, "arriving now" once the
              // ETA hits zero. Window + ETA are resolver-driven.
              formatMobileV2StopHeader(liveStop, routeTotalStops, ctx.locale).sub
            : activeTabId === "mobile-route"
            ? // Design ScrRoute subtitle (flow-route.jsx:25):
              // "<visible stops> of <total stops> · <sort label>". The
              // visible count + sort label are now LIVE — they reflect
              // the active saved view's filter + sort (F8/F9).
              (routeRpc.data === undefined ? "" : formatMobileV2ListSubtitle({
                visible: routeViewResult.rows.length,
                total: routeTotalStops,
                noun: "stopCount",
                sort: getMobileV2RouteSortLabel(routeSortKey, strings).toLowerCase(),
                strings,
                locale: ctx.locale,
              }))
            : activeTabId === "mobile-map"
              ? // Distance is omitted: no live route-distance resolver yet.
                (routeRpc.data === undefined ? "" : selectFieldOpsPluralForm(strings.header, "stopsLeft", ctx.locale, routeMapView.pendingCount).replace("{count}", () => headerNumber(routeMapView.pendingCount)))
              : activeTabId === "mobile-pickups"
            ? (pickupsRpc.data === undefined ? "" : (() => {
                const pending = livePickups.filter((p) => p.status === "pending");
                return selectFieldOpsPluralForm(strings.header, "collectSub", ctx.locale, pending.length)
                  .replace("{count}", () => headerNumber(pending.length))
                  .replace("{parcels}", () => formatMobileV2ParcelCount(pending.reduce((n, p) => n + p.expectedQty, 0), ctx.locale));
              })())
            : activeTabId === "mobile-pickup-detail"
              ? (() => {
                  const p = livePickups.find((x) => x.id === activePickupId);
                  if (p === undefined) return "";
                  const pickupCode = formatMobileV2HeaderCode(p.id) || formatMobileV2HeaderCode(p.wb);
                  return joinHkFacts([pickupCode, formatMobileV2PickupWindow(p.window, ctx.locale)], ctx.locale);
                })()
              : activeTabId === "mobile-wallet"
                ? strings.header.walletSub
                : activeTabId === "mobile-returns"
                  ? (returnsRpc.data === undefined ? "" : strings.header.returnsSub
                      .replace("{failed}", () => selectFieldOpsPluralForm(strings.header, "returnsFailed", ctx.locale, liveReturns.failed.length).replace("{count}", () => headerNumber(liveReturns.failed.length)))
                      .replace("{returned}", () => selectFieldOpsPluralForm(strings.header, "returnsReturned", ctx.locale, liveReturns.returned.length).replace("{count}", () => headerNumber(liveReturns.returned.length))))
                  : activeTabId === "mobile-hub-pickup"
                    ? (() => {
                        if (hubPickupRpc.data === undefined) return "";
                        const remaining = liveHubPickup.filter((q) => !hubPickupResolved.has(q.id)).length;
                        return selectFieldOpsPluralForm(strings.header, "customersWaiting", ctx.locale, remaining).replace("{count}", () => headerNumber(remaining));
                      })()
                    : activeTabId === "mobile-hold"
                      ? (() => {
                          if (holdRpc.data === undefined) return "";
                          const remaining = liveHold.filter((h) => !holdResolved.has(h.id)).length;
                          return selectFieldOpsPluralForm(strings.header, "hold", ctx.locale, remaining).replace("{count}", () => headerNumber(remaining));
                        })()
                      : activeTabId === "mobile-cash-drop"
                        ? liveCashDrop.safeLocation
                        : activeTabId === "mobile-cod-ledger"
                          ? liveCodLedgerSubtitle
                        : activeTabId === "mobile-settlements"
                          ? selectFieldOpsPluralForm(strings.header, "settlements", ctx.locale, liveSettlements.summary.count)
                              .replace("{count}", () => headerNumber(liveSettlements.summary.count))
                              .replace("{amount}", () => formatMobileV2Amount(liveSettlements.summary.varianceAmount, ctx.locale))
                              .replace("{currency}", () => liveSettlements.summary.currency ?? tenantCurrency ?? "")
                        : activeTabId === "mobile-eor"
                          // EOR route labels are resolver-driven. Empty
                          // labels render the live summary alone instead of
                          // falling back to fixture text.
                          ? (eorRpc.data === undefined ? "" : [
                              formatMobileV2HeaderCode(liveEor.routeLabel, "RUN"),
                              strings.eor.deliveryProgress
                                .replace("{delivered}", () => headerNumber(liveEor.summary.delivered))
                                .replace("{total}", () => headerNumber(liveEor.summary.total)),
                            ].filter(Boolean).join(" · "))
                          : activeTabId === "mobile-trip-nav" || activeTabId === "mobile-trip-detail"
                            ? (openTrip === undefined ? "" : joinHkFacts([formatMobileV2HeaderCode(openTrip.id, "TRIP"), openTrip.vehicle.trim()], ctx.locale))
                            : activeTabId === "mobile-loader-scan" || activeTabId === "mobile-scan"
                              ? joinHkFacts([liveLoaderToday.routeLabel, scanBayLabel === "" ? "" : formatFieldOpsTemplate(strings.loaderScan.bay, { bay: formatMobileV2Bay(scanBayLabel, ctx.locale) }, ctx.locale)], ctx.locale)
                            : activeTabId === "mobile-sortation"
                              ? strings.header.sortationSub.replace("{wave}", () => headerNumber(sortationWaveNumber))
                                  .replace("{count}", () => headerNumber(liveSortation.inductedThisSession + sortationInductedBoost))
                              : activeTabId === "mobile-lookup"
                                ? strings.header.lookupSub
                                : activeTabId === "mobile-tasks"
                                  ? tasksSubtitle
                                  : activeTabId === "mobile-pre-shift"
                                    ? formatMobileV2PreShiftSubtitle({
                                        routeDisplayCode: isShowcase
                                          ? MOBILE_V2_PREVIEW_PRE_SHIFT.shiftId
                                          : routeRpc.data?.manifestSummary?.routeLabel ?? routeRpc.data?.routeId ?? null,
                                        routeRunId: activeRouteRunId,
                                        opsSessionId: props.driverShift?.activeOpsSessionId ?? null,
                                        stopCount: routeTotalStops,
                                        locale: ctx.locale,
                                      })
                                    : activeTabId === "mobile-pre-shift-checklist"
                                      ? formatFieldOpsTemplate(strings.checklistScreen.progress, {
                                          done: headerNumber(preShiftChecks.checkedIds.length),
                                          total: headerNumber(preShiftChecks.items.length),
                                        }, ctx.locale)
                                    : activeTabId === "mobile-cleaning"
                                      ? headerStep(4, livePreShiftCadence?.cleaningCadenceLabel ?? "")
                                      : activeTabId === "mobile-kyc-id"
                                        ? headerStep(1, "")
                                        : activeTabId === "mobile-kyc-vehicle"
                                          ? headerStep(2, "")
                                          : activeTabId === "mobile-kyc-vehicle-photos"
                                            ? headerStep(3, selectFieldOpsPluralForm(strings.header, "vehiclePhotosStep", ctx.locale, liveVehicleAngles.length)
                                                .replace("{captured}", () => headerNumber(liveCapturedVehicleAngleIds.length))
                                                .replace("{total}", () => headerNumber(liveVehicleAngles.length)))
                                  : activeTabId === "mobile-trips"
                                    ? strings.header.tripsSub
                                    : activeTabId === "mobile-outbox"
                                      ? deviceStateUnknown
                                        ? strings.liveReads.deviceStateUnknown
                                        : strings.header.outboxSub
                                            .replace("{outbox}", () => outboxEntries.length > 0
                                              ? selectFieldOpsPluralForm(strings.header, "outboxActive", ctx.locale, outboxEntries.length).replace("{count}", () => headerNumber(outboxEntries.length))
                                              : strings.header.outboxQueued.replace("{count}", () => headerNumber(queueCount)))
                                            .replace("{network}", () => (online ? strings.header.online : strings.header.offline))
                                      : activeTabId === "mobile-inbox"
                                      ? comms.inbox !== null && comms.inbox.unreadCount > 0
                                        ? strings.inboxScreen.unreadCount.replace("{count}", () => headerNumber(comms.inbox?.unreadCount ?? 0))
                                        : strings.inboxScreen.subtitle
                                      : activeTabId === "mobile-more"
                                      ? strings.header.moreSub
                                      // F1: loader / rider / supervisor home subtitles.
                                      : activeTabId === "mobile-loader-today"
                                        // E6: the loader resolver honestly returns an empty
                                        // `waveLabel` until a loader-wave source table ships,
                                        // so an absent wave assignment must not leave a blank
                                        // subtitle — degrade to a live-routes count descriptor.
                                        ? (liveLoaderToday.waveLabel.length > 0
                                            ? liveLoaderToday.waveLabel
                                            : selectFieldOpsPluralForm(strings.header, "loaderStagingSub", ctx.locale, liveLoaderToday.liveRoutes).replace("{count}", () => headerNumber(liveLoaderToday.liveRoutes)))
                                        : activeTabId === "mobile-rider-today"
                                          // Join non-empty segments only: the rider resolver honestly
                                          // returns an empty `employeeId` until a rider-gig source
                                          // table ships (E5), so an absent id must not leave a stray
                                          // " ·  · " separator.
                                          ? (riderTodayRpc.data === undefined ? "" : joinHkFacts([strings.header.bike, formatMobileV2HeaderCode(liveRiderToday.employeeId), liveRiderToday.online ? strings.shell.online : strings.shell.offline], ctx.locale))
                                          : activeTabId === "mobile-supervisor-today"
                                            ? (supervisorQueueRpc.data === undefined ? "" : joinHkFacts([strings.supervisorQueue.pending.replace("{count}", supervisorPendingCount), liveSupervisorQueue.supervisorName], ctx.locale))
                                            : activeTabId === "mobile-today"
                                              ? formatFieldOpsDay(new Date(), ctx.locale, props.timeZone)
                                              : resolveFieldOpsWorkRoleLabel(activeRole, localeCode)
        }
        onBack={
          // Demo-parity fix: only true detail / sub-flow screens show
          // the back chevron. Tab-roots (lists, dashboards) show the
          // hamburger menu to open the drawer instead.
          accountNav.back !== undefined ? accountNav.back : hub.screen !== null ? hub.screen.onBack : activeTabId === "mobile-stop"
            ? () => setActiveTabId("mobile-tasks")
            : activeTabId === "mobile-pod"
              ? () => {
                  setPodFailSheetOpen(false);
                  setActiveTabId("mobile-stop");
                }
              : activeTabId === "mobile-loader-scan" || activeTabId === "mobile-scan"
                ? () => setActiveTabId(hub.scanReturnTab ?? scanOriginTabId)
                : activeTabId === "mobile-pickup-detail"
                  ? () => setActiveTabId("mobile-pickups")
                  : activeTabId === "mobile-trip-detail"
                    ? () => setActiveTabId("mobile-trips")
                    : activeTabId === "mobile-trip-nav"
                      ? () => setActiveTabId("mobile-trip-detail")
                      : activeTabId === "mobile-map"
                        ? // Live-route map is reached from the Route
                          // screen — back returns there.
                          () => setActiveTabId("mobile-route")
                        : activeTabId === "mobile-pre-shift"
                          ? () => setActiveTabId("mobile-today")
                          : activeTabId === "mobile-cleaning" || activeTabId === "mobile-pre-shift-checklist"
                            ? () => setActiveTabId("mobile-pre-shift")
                            : activeTabId === "mobile-kyc-id"
                              ? () => setActiveTabId("mobile-pre-shift")
                              : activeTabId === "mobile-kyc-vehicle"
                                ? () => setActiveTabId("mobile-kyc-id")
                                : activeTabId === "mobile-kyc-vehicle-photos"
                                  ? () => setActiveTabId("mobile-kyc-vehicle")
                            : activeTabId === "mobile-inbox"
                              ? () => setActiveTabId(inboxReturnTabId)
                            : undefined
        }
        onMenu={
          // Tab-roots (drawer-reachable screens) all get a hamburger to
          // re-open the drawer; detail screens above leave it undefined
          // so the back chevron shows in its place.
          activeTabId === "mobile-tasks" ||
          activeTabId === "mobile-route" ||
          activeTabId === "mobile-pickups" ||
          activeTabId === "mobile-trips" ||
          activeTabId === "mobile-sortation" ||
          activeTabId === "mobile-lookup" ||
          activeTabId === "mobile-today" ||
          activeTabId === "mobile-loader-today" ||
          activeTabId === "mobile-rider-today" ||
          activeTabId === "mobile-supervisor-today" ||
          activeTabId === "mobile-wallet" ||
          activeTabId === "mobile-returns" ||
          activeTabId === "mobile-hub-pickup" ||
          activeTabId === "mobile-hold" ||
          activeTabId === "mobile-cash-drop" ||
          activeTabId === "mobile-cod-ledger" ||
          activeTabId === "mobile-settlements" ||
          activeTabId === "mobile-eor" ||
          activeTabId === "mobile-more" ||
          activeTabId === "mobile-outbox"
            ? () => setDrawerOpen(true)
            : undefined
        }
        right={
          routeReadDenied ? null : activeTabId === "mobile-stop" ? (
            // Design ScrStopDetail app bar (flow-route.jsx:319) carries a
            // `map` icon at top-right that opens the live-route map.
            <FxIconButton
              icon="map"
              iconSize={20}
              slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
              color={ctx.theme.ink}
              accessibilityLabel={strings.actionAccessibility.openRouteMap}
              onPress={() => setActiveTabId("mobile-map")}
            />
          ) : activeTabId === "mobile-route" ? (
            // Design ScrRoute app bar (flow-route.jsx) carries a `map`
            // icon at top-right that opens the live-route map.
            <FxIconButton
              icon="map"
              iconSize={20}
              slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
              color={ctx.theme.ink}
              accessibilityLabel={strings.actionAccessibility.openRouteMap}
              onPress={() => setActiveTabId("mobile-map")}
            />
          ) : activeTabId === "mobile-map" ? (
            // Design ScrMap app bar carries a `list` icon that returns to
            // the route stop list.
            <FxIconButton
              icon="list"
              iconSize={20}
              slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
              color={ctx.theme.ink}
              accessibilityLabel={strings.actionAccessibility.openRouteList}
              onPress={() => setActiveTabId("mobile-route")}
            />
          ) : activeTabId === "mobile-pickups" && pickupsMapOpen ? (
            <FxIconButton
              icon="list"
              iconSize={20}
              slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
              color={ctx.theme.ink}
              accessibilityLabel={strings.pickupsScreen.openList}
              onPress={() => setPickupsMapOpen(false)}
            />
          ) : activeTabId === "mobile-cash-drop" && canOpenTab("mobile-cod-ledger") ? (
            <FxIconButton
              icon="list"
              iconSize={20}
              slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
              color={ctx.theme.ink}
              accessibilityLabel={strings.shell.screenTitles.codLedger}
              onPress={() => setActiveTabId("mobile-cod-ledger")}
            />
          ) : activeTabId === "mobile-cod-ledger" && canOpenTab("mobile-settlements") ? (
            <FxIconButton
              icon="doc"
              iconSize={20}
              slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
              color={ctx.theme.ink}
              accessibilityLabel={strings.settlements.title}
              onPress={() => setActiveTabId("mobile-settlements")}
            />
          ) : activeTabId === "mobile-sortation" ? (
            sortationRpc.data === undefined ? null : (
            <FxChip theme={ctx.theme} dense>
              {strings.header.sortationRate.replace("{rate}", () => headerNumber(liveSortation.throughputPerHour))}
            </FxChip>
            )
          ) : activeTabId === "mobile-tasks" ? (
            // Design ScrTasks (flow-tasks.jsx:493-496): a `scan` icon
            // button sits at the app-bar top-right. Opens the scan screen.
            <FxIconButton
              icon="scan"
              iconSize={20}
              slot={MOBILE_V2_DIMENSIONS.appBarActionSlot}
              color={ctx.theme.ink}
              accessibilityLabel={strings.tasksScreen.scanBarcode}
              onPress={() => setActiveTabId("mobile-scan")}
            />
          ) : activeTabId === "mobile-loader-today" ? (
            // F1: loader-home right chip — design ScrLoaderToday "Loader".
            <FxChip theme={ctx.theme} tone="info" icon="package" dense>
              {strings.header.loader}
            </FxChip>
          ) : activeTabId === "mobile-rider-today" ? (
            // F1: rider-home right chip — design ScrRiderToday online state.
            riderTodayRpc.data === undefined ? null : (
            <FxChip
              theme={ctx.theme}
              tone={liveRiderToday.online ? "success" : "neutral"}
              icon={liveRiderToday.online ? "check" : "wifi-off"}
              dense
            >
              {liveRiderToday.online ? strings.shell.online : strings.shell.offline}
            </FxChip>
            )
          ) : activeTabId === "mobile-today" || activeTabId === "mobile-more" ? comms.inboxBell : null
        }
        contextHeader={
          !isShowcase && activeRoleSettled
            ? {
                brandName: props.brandName,
                organizationName: props.tenantName,
                role: activeRole,
                online,
                policyNoticeCode: props.policyNoticeCode,
                onSupport: comms.openSupport,
              }
            : null
        }
        online={online}
        // B3 fix: the sync banner's transient "Syncing N…" state must
        // reflect the REAL drain-in-flight flag. The native shell sets
        // connectivity.syncing TRUE while drainMobileV2Outbox runs; the
        // `?v2=preview` showcase keeps it FALSE (no live outbox).
        syncing={connectivity.syncing}
        queueCount={queueCount}
        onSyncPress={handleManualSync}
        tabs={{
          visibleSections,
          activeRole,
          activeItemId: activeTabId,
          onPressTab,
          maxTabs: 5,
        }}
        toast={toast}
        onDismissToast={() => setToast(null)}
      >
        {routeReadDenied ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={false}
            isError
            errorTitle={routeReadAccess.title}
            errorMessage={routeReadAccess.message}
            retryLabel={routeReadAccess.openMenu}
            onRetry={() => setDrawerOpen(true)}
          >
            {null}
          </MobileV2ListStateView>
        ) : gatedTabAccess === "pending" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={!navigationRpc.isError}
            isError={navigationRpc.isError}
            errorMessage={formatMobileV2UserError(navigationRpc.error, strings.liveReads.accessLoadFailed)}
            retryLabel={strings.liveReads.retry}
            onRetry={() => { void navigationRpc.refetch(); }}
          >
            {null}
          </MobileV2ListStateView>
        ) : isMobileV2AccountTab(activeTabId) ? (
          <MobileV2AccountSurface
            tabId={activeTabId}
            role={activeRole}
            profile={profile}
            identityState={profileIdentityState}
            onboarding={onboardingReadbackRpc.data}
            onboardingError={onboardingReadbackRpc.isError
              ? {
                  message: formatMobileV2UserError(onboardingReadbackRpc.error, strings.rpcErrors.documents, strings.routeReadAccess.title),
                  onRetry: () => { void onboardingReadbackRpc.refetch(); },
                }
              : undefined}
            documents={liveKycDocs}
            route={eorRpc.data?.summary}
            waitingToSend={deviceStateUnknown ? null : queueCount}
            canOpenTab={canOpenTab}
            onOpenTab={accountNav.open}
            onOpenIncident={() => openIncidentSheet(null)}
            onSyncNow={handleManualSync}
            onSignOut={handleSignOut}
            onNotice={(message) => setToast({ id: `account-${Date.now()}`, message, kind: "info" })}
            onNotificationsAllowed={props.onNotificationsAllowed}
          />
        ) : activeTabId === "mobile-inbox" ? (
          comms.inboxScreen
        ) : activeTabId === "mobile-more" ? (
          <MobileV2MoreScreen
            theme={ctx.theme}
            locale={ctx.locale}
            timeZone={props.timeZone}
            activeThemeKey={ctx.themeKey}
            availableThemeKeys={ctx.availableThemeKeys ?? MOBILE_V2_THEME_KEYS}
            onSelectTheme={(k) => ctx.setTheme(k)}
            density={ctx.density}
            onSelectDensity={ctx.setDensity}
            onOpenProfile={() => accountNav.open(MOBILE_V2_PROFILE_TAB)}
            onOpenSettings={() => accountNav.open(MOBILE_V2_SETTINGS_TAB)}
            activeRole={activeRole}
            availableRoles={availableRoles}
            onSelectRole={handleActiveRoleChange}
            online={online}
            // B3 fix: real outbox entries in the native shell
            // (props.outboxEntries, fed from the live outbox); the
            // `?v2=preview` showcase has no live outbox so it uses the
            // design-rehearsal fixture (visual baseline unchanged).
            outbox={outboxEntries}
            onClearDead={hasDeadOutboxEntries ? handleClearDeadOutbox : undefined}
            clearingDead={clearingDeadOutbox}
            deviceStateUnknownLabel={deviceStateUnknown ? strings.liveReads.deviceStateUnknown : undefined}
            userName={profile.name}
            userBadge={profile.badge}
            identityState={profileIdentityState}
            onSyncNow={handleManualSync}
            driverShift={moreDriverShift}
            loaderSession={loaderSessionPanel}
            breakEntry={comms.breakEntry}
            inbox={comms.inbox}
            onOpenIncident={() => openIncidentSheet(null)}
            onOpenDiagnostics={() => {
              // Route to the More-screen diagnostics surface. The
              // dedicated /mobile/diagnostics route is registered in
              // ui_navigation; until that screen is mounted in the V2
              // shell, surface the resolved access context inline.
              const diagItem = resolvedNav
                .flatMap((s) => s.items)
                .find((i) => i.id === "mobile-diagnostics");
              if (diagItem !== undefined) {
                setActiveTabId(diagItem.id);
                return;
              }
              setToast({
                id: `diag-${Date.now()}`,
                message: formatFieldOpsTemplate(strings.outbox.queueSummary, { count: headerNumber(queueCount), status: online ? strings.shell.online : strings.shell.offline }, ctx.locale),
                kind: "info",
              });
            }}
            onSignOut={handleSignOut}
          />
        ) : activeTabId === "mobile-outbox" ? (
          <MobileV2SyncQueueScreen
            theme={ctx.theme}
            locale={ctx.locale}
            timeZone={props.timeZone}
            queue={syncQueueEntries}
            connectivity={syncQueueConnectivity}
            lastSyncMs={props.lastSyncMs ?? (isShowcase ? MOBILE_V2_PREVIEW_SYNC_QUEUE.lastSyncMs : null)}
            onFlushNow={handleManualSync}
            onClearDead={hasDeadOutboxEntries ? handleClearDeadOutbox : undefined}
            clearingDead={clearingDeadOutbox}
          />
        ) : hub.screen !== null ? hub.screen.body : activeTabId === "mobile-loader-today" ? (
          // F1 fix: the loader "Home" tab renders the REAL loader-today
          // screen (resolver-backed via useFieldopsLoaderTodayRpc).
          // Previously this tab fell through to a debug sandbox.
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(loaderTodayRpc)}
            isError={loaderTodayRpc.isError}
            errorMessage={formatMobileV2UserError(loaderTodayRpc.error, strings.rpcErrors.loaderHome, strings.routeReadAccess.title)}
            onRetry={() => { void loaderTodayRpc.refetch(); }}
          >
            <MobileV2LoaderTodayScreen
              theme={ctx.theme}
              locale={ctx.locale}
              onRetryQuickActions={() => { void loaderTodayRpc.refetch(); }}
              waveLabel={liveLoaderToday.waveLabel}
              cutOff={liveLoaderToday.cutOff}
              coldChainCount={liveLoaderToday.coldChainCount}
              liveRoutes={liveLoaderToday.liveRoutes}
              totalParcels={liveLoaderToday.totalParcels}
              scannedParcels={liveLoaderToday.scannedParcels}
              driversWaiting={liveLoaderToday.driversWaiting}
              quickActions={
                // Added here, not by the server: the previous release treats an unknown tile as Sync.
                liveLoaderToday.quickActions === null ? null : [
                  ...liveLoaderToday.quickActions.filter((a) => a.id !== "day-count" && a.id !== "receiving"),
                  { id: "receiving", icon: "package", label: "", sub: "" },
                  { id: "day-count", icon: "check-double", label: "", sub: "" },
                ]
              }
              drivers={liveLoaderToday.drivers}
              onSelectAction={(id) => {
                // Each quick action opens its own screen. No fabricated toast.
                if (id === "loader-scan") hub.openScan({ bay: null, action: null, returnTab: "mobile-loader-today" });
                else if (id === "loader-manifest") setActiveTabId("mobile-loader-manifest");
                else if (id === "bay-board") setActiveTabId("mobile-bay-board");
                else if (id === "inbound") setActiveTabId("mobile-inbound-dock");
                else if (id === "receiving") setActiveTabId("mobile-receiving");
                else if (id === "day-count") hub.openDayCount();
                else if (id === "hold") setActiveTabId("mobile-hold");
                else handleManualSync();
              }}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-rider-today" ? (
          // F1 fix: the rider "Home" tab renders the REAL rider-today
          // screen (resolver-backed via useFieldopsRiderTodayRpc).
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(riderTodayRpc)}
            isError={riderTodayRpc.isError}
            errorMessage={formatMobileV2UserError(riderTodayRpc.error, strings.rpcErrors.riderHome, strings.routeReadAccess.title)}
            onRetry={() => { void riderTodayRpc.refetch(); }}
          >
            <MobileV2RiderTodayScreen
              theme={ctx.theme}
              locale={ctx.locale}
              assignmentEntry={assignmentEntry}
              greetingName={liveRiderToday.greetingName}
              employeeId={liveRiderToday.employeeId}
              online={liveRiderToday.online}
              earningsToday={liveRiderToday.earningsToday}
              tripsCompleted={liveRiderToday.tripsCompleted}
              rating={liveRiderToday.rating}
              shiftDuration={liveRiderToday.shiftDuration}
              active={liveRiderToday.active}
              upcoming={liveRiderToday.upcoming}
              currency={liveRiderToday.currency ?? tenantCurrency}
              onNavigatePickup={() =>
                // Real maps intent to the active ticket's pickup.
                runIntent(
                  () =>
                    openMobileV2Maps(
                      liveRiderToday.active?.pickup ?? "",
                    ),
                  {
                    success: strings.shell.openingNavigation,
                    missing: strings.riderToday.noPickup,
                  },
                )
              }
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-supervisor-today" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(supervisorQueueRpc)}
            isError={supervisorQueueRpc.isError && supervisorQueueRpc.data === undefined}
            errorMessage={strings.supervisorQueue.loadFailed}
            onRetry={() => { void supervisorQueueRpc.refetch(); }}
          >
            <MobileV2SupervisorScreen
              theme={ctx.theme}
              locale={ctx.locale}
              timeZone={props.timeZone}
              supervisorName={liveSupervisorQueue.supervisorName}
              queue={liveSupervisorQueue.queue}
              activeId={supervisorActiveId ?? liveSupervisorQueue.activeId}
              incidentTypes={incidentTypes}
              onSelectItem={setSupervisorActiveId}
              showDemoActions={isShowcase}
              onRefresh={async () => (await supervisorQueueRpc.refetch()).isSuccess}
              onDecide={canDecideSupervisorApprovals ? async (itemId, action, reason, requestKey) => {
                await supervisorDecision.mutateAsync({
                  p_item_id: itemId,
                  p_action: action,
                  p_reason: reason,
                  p_idempotency_key: requestKey,
                });
                const [queue] = await Promise.all([
                  supervisorQueueRpc.refetch(),
                  itemId.startsWith("run:") ? tasksRpc.refetch() : undefined,
                ]);
                if (!queue.isSuccess) return false;
                const item = queue.data.queue.find((entry) => entry.id === itemId);
                return action === "clarify" || action === "answer" ? item?.reviewState === action : item === undefined;
              } : undefined}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-trip-nav" ? (
          (() => {
            const base = findOpenTrip();
            if (base === undefined) return renderMissingTrip();
            const stageOverride = isShowcase ? tripStageOverrides.get(base.id) : undefined;
            const { latitude, longitude } = base.dest;
            const directions =
              latitude != null && longitude != null
                ? () => openMobileV2Url(buildMobileV2MapsUrlFromCoords(latitude, longitude))
                : base.dest.name === MOBILE_V2_UNKNOWN_TRIP_DEST
                  ? null
                  : () => openMobileV2Maps(base.dest.name);
            return (
              <MobileV2TripNavScreen
                theme={ctx.theme}
                locale={ctx.locale}
                trip={{
                  id: base.id,
                  vehicle: base.vehicle === "—" ? null : base.vehicle,
                  sealNo: base.sealNo,
                  origin: base.origin,
                  dest: base.dest,
                  etaMin: base.etaMin,
                  distanceKm: base.distance,
                  plannedArrive: base.plannedArrive ? formatMobileV2WallClock(base.plannedArrive, ctx.locale) : null,
                }}
                onOpenDirections={directions === null ? undefined : () =>
                  runIntent(directions, { success: strings.shell.openingNavigation, missing: strings.stop.noAddress })
                }
                onReportIncident={() => openIncidentSheet(null)}
                onArrived={(stageOverride ?? base.stage) !== "in-transit" ? undefined : () =>
                  advanceTripStageWithReadback({
                    trip: base,
                    nextStage: "arrived",
                    sealNo: null,
                    successMessage: formatFieldOpsTemplate(strings.tripNav.arrivedAt, { destination: base.dest.name }, ctx.locale),
                    afterReadback: () => setActiveTabId("mobile-trip-detail"),
                  })
                }
                isArriving={tripStageReadbackPending}
              />
            );
          })()
        ) : activeTabId === "mobile-eor" ? (
          (() => {
            // P0 audit fix: derive allDone in render so the onComplete
            // handler reads from the same closure as the rendered CTA.
            // The previous handler read `eorChecked` from a stale closure
            // when the user tapped the last checkbox + Complete in fast
            // sequence; the rendered CTA flipped to success but the
            // handler saw the pre-toggle set.
            const eorAllDone = liveEor.checklist.every((i) => eorChecked.has(i.id));
            return (
              <MobileV2ListStateView
                theme={ctx.theme}
                locale={ctx.locale}
                isLoading={isMobileV2ListLoading(eorRpc)}
                isError={eorRpc.isError}
                errorMessage={strings.eor.loadFailed}
                onRetry={() => { void eorRpc.refetch(); }}
              >
              <MobileV2EorScreen
                theme={ctx.theme}
                locale={ctx.locale}
                timeZone={props.timeZone}
                summary={liveEor.summary}
                checklist={liveEor.checklist}
                cashByCurrency={liveEor.recon?.cashByCurrency}
                legacyCashCounted={liveEor.recon?.legacyCashCounted}
                checked={eorChecked}
                lastRecon={liveEor.lastRecon}
                currency={profile.currency}
                performanceNote={liveEor.performanceNote ?? undefined}
                isCompleting={submitEodReconMutation.isPending}
                onToggle={(id) =>
                  setEorChecked((prev) => {
                    const next = new Set(prev);
                    if (next.has(id)) next.delete(id);
                    else next.add(id);
                    return next;
                  })
                }
                onComplete={() => {
                  // E7: the shift-end CTA submits a REAL end-of-day
                  // reconciliation via submit_fieldops_eod_recon_v1 only
                  // when the resolver supplies a real `recon` block — it
                  // never submits the preview fixture's recon as live data.
                  // resolve_fieldops_eor_v1 now aggregates a route-scoped
                  // recon block when a caller-owned route exists. If that
                  // block is absent, the CTA still surfaces the honest
                  // unavailable path instead of persisting fabricated
                  // fixture figures into the real decision_log write.
                  //
                  // E10 hard-gate: the recon is read STRICTLY from the
                  // settled `eorRpc` envelope, never the screen-level
                  // `liveEor` fixture fallback — so an in-flight query
                  // (`eorRpc.data === undefined`) yields a null recon and
                  // the honest "unavailable" path, never the fixture recon.
                  if (!eorAllDone) {
                    setToast({
                      id: `eor-${Date.now()}`,
                      message: strings.eor.completeAllFirst,
                      kind: "warning",
                    });
                    return;
                  }
                  const recon = eorRpc.data?.recon ?? null;
                  if (recon === null) {
                    setToast({
                      id: `eor-${Date.now()}`,
                      message: strings.eor.reconUnavailable,
                      kind: "info",
                    });
                    return;
                  }
                  const routeRunId = recon.routeRunId ?? activeRouteRunId;
                  submitEodReconMutation.mutate(
                    routeRunId == null ? recon : { ...recon, routeRunId },
                    {
                      onSuccess: () => {
                        setToast({
                          id: `eor-${Date.now()}`,
                          message: strings.eor.submitSuccess,
                          kind: "success",
                        });
                        void eorRpc.refetch();
                      },
                      onError: (err) => {
                        if (isMobileV2WriteQueued(err)) {
                          setToast({
                            id: `eor-queued-${Date.now()}`,
                            message: strings.delivered.waitingToSend,
                            kind: "info",
                          });
                          return;
                        }
                        setToast({
                          id: `eor-err-${Date.now()}`,
                          message: strings.eor.submitFailed,
                          kind: "danger",
                        });
                      },
                    },
                  );
                }}
              />
              </MobileV2ListStateView>
            );
          })()
        ) : activeTabId === "mobile-settlements" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(settlementsRpc)}
            isError={settlementsRpc.isError}
            errorMessage={formatMobileV2UserError(settlementsRpc.error, strings.rpcErrors.settlements, strings.routeReadAccess.title)}
            onRetry={() => { void settlementsRpc.refetch(); }}
          >
            <MobileV2SettlementsScreen
              theme={ctx.theme}
              locale={ctx.locale}
              timeZone={props.timeZone}
              data={liveSettlements}
              currency={tenantCurrency}
              refreshing={settlementsRpc.isFetching}
              onRefresh={() => { void settlementsRpc.refetch(); }}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-cod-ledger" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(cashDropRpc) || isMobileV2ListLoading(routeRpc)}
            isError={cashDropRpc.isError || routeRpc.isError}
            errorMessage={strings.codLedgerCard.loadFailed}
            onRetry={() => {
              void cashDropRpc.refetch();
              void routeRpc.refetch();
            }}
          >
          <MobileV2CodLedgerScreen
            theme={ctx.theme}
            locale={ctx.locale}
            timeZone={props.timeZone}
            collected={liveCodLedgerCollected}
            expected={liveCodLedgerExpected}
            armedExpected={liveCodLedgerArmedExpected}
            codTotals={liveCodLedgerMixed ? liveCodLedgerTotals : undefined}
            stops={liveCodLedgerStops}
            lastHandoff={liveCashDrop.lastDrop ?? null}
            lastHandoffs={cashDropReadbacks}
            handoverOptions={liveCodLedgerHandovers}
            currency={liveCodLedgerCurrency}
            hasUnrecordedCash={liveHasUnrecordedCash}
            submitting={cashDropSubmitting}
            onHandOver={(requestedCurrency) => {
              if (
                cashDropSubmitInFlightRef.current ||
                signCashDropMutation.isPending ||
                cashDropReadbackPending
              ) {
                return;
              }
              if (liveHasUnrecordedCash) return;
              const normalizedRequested = requestedCurrency?.trim().toUpperCase();
              const handover =
                normalizedRequested !== undefined && normalizedRequested.length > 0
                  ? (liveCodLedgerHandovers.find((entry) => entry.currency === normalizedRequested) ?? null)
                  : liveCodLedgerHandovers.length === 1
                    ? (liveCodLedgerHandovers[0] ?? null)
                    : null;
              if (handover === null) {
                setToast({
                  id: `cod-handoff-blocked-${Date.now()}`,
                  message: liveCashDropMixed
                    ? strings.liveReads.codMixedCurrencyHandover
                    : strings.cashDrop.currencyRequiredToSign,
                  kind: "warning",
                });
                return;
              }
              const handoffAmount = handover.amount;
              cashDropSubmitInFlightRef.current = true;
              setCashDropReadbackPending(true);
              try {
                signCashDropMutation.mutate(
                  {
                    p_expected_amount: handoffAmount,
                    p_actual_amount: handoffAmount,
                    p_currency: handover.currency,
                    p_route_run_id: activeRouteRunId,
                    p_supervisor_name: null,
                    p_photo_id: null,
                  },
                  {
                    onSuccess: async (write) => {
                      try {
                        const [cashDropReadback] = await Promise.all([
                          cashDropRpc.refetch(),
                          routeRpc.refetch(),
                          eorRpc.refetch(),
                        ]);
                        const confirmedDrop = cashDropReadback.data?.lastDrop ?? null;
                        if (
                          !isShowcase &&
                          !mobileV2CashDropMatchesWrite(
                            confirmedDrop,
                            write,
                            handoffAmount,
                            handoffAmount,
                          )
                        ) {
                          setToast({
                            id: `cod-handoff-readback-err-${Date.now()}`,
                            message: strings.cashDrop.handoffConfirmationMismatch,
                            kind: "danger",
                          });
                          return;
                        }
                        recordVerifiedCashDrop(
                          confirmedDrop ?? {
                            decisionLogId: write.decision_log_id,
                            state: write.state ?? "balanced",
                            expectedSar: handoffAmount,
                            actualSar: handoffAmount,
                            varianceSar: 0,
                            currency: handover.currency,
                            submittedAt: new Date().toISOString(),
                          },
                          handover.currency,
                        );
                        setToast({
                          id: `cod-handoff-${Date.now()}`,
                          message: strings.cashDrop.handoffSaved.replace("{amount}", () =>
                            isolateFieldOpsValue(formatMobileV2CurrencyCompact(handoffAmount, handover.currency, { locale: ctx.locale }))
                          ),
                          kind: "success",
                        });
                      } catch {
                        setToast({
                          id: `cod-handoff-readback-err-${Date.now()}`,
                          message: strings.cashDrop.handoffConfirmationMismatch,
                          kind: "danger",
                        });
                      } finally {
                        releaseCashDropSubmitLock();
                      }
                    },
                    onError: (err) => {
                      try {
                        if (isMobileV2WriteQueued(err)) {
                          setToast({
                            id: `cod-handoff-queued-${Date.now()}`,
                            message: strings.delivered.waitingToSend,
                            kind: "info",
                          });
                          return;
                        }
                        setToast({
                          id: `cod-handoff-err-${Date.now()}`,
                          message: strings.cashDrop.handoffFailed,
                          kind: "danger",
                        });
                      } finally {
                        releaseCashDropSubmitLock();
                      }
                    },
                  },
                );
              } catch (err) {
                releaseCashDropSubmitLock();
                throw err;
              }
            }}
          />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-cash-drop" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(cashDropRpc) || isMobileV2ListLoading(routeRpc)}
            isError={cashDropRpc.isError || routeRpc.isError}
            errorMessage={strings.cashDrop.loadFailed}
            onRetry={() => {
              void cashDropRpc.refetch();
              void routeRpc.refetch();
            }}
          >
          <MobileV2CashDropScreen
            theme={ctx.theme}
            locale={ctx.locale}
            timeZone={props.timeZone}
            expectedSar={liveCashDropExpected}
            countedSar={cashCountedEffective}
            supervisorName={cashSupervisorEffective}
            safeLocation={liveCashDrop.safeLocation}
            lastDrop={activeCashDropLastDrop}
            currency={liveCashDropCurrency}
            currencyOptions={liveCashDropHandovers.length > 1 ? liveCashDropHandovers : undefined}
            onSelectCurrency={(nextCurrency) => {
              setSelectedCashDropCurrency(nextCurrency);
              setCashPhotoCaptureError(null);
            }}
            mixedCurrencies={false}
            hasUnrecordedCash={liveHasUnrecordedCash}
            unrecordedAmount={unrecordedCashAmount}
            submitting={cashDropSubmitting}
            photoCaptured={cashPhotoArtifactId !== null}
            photoArtifactId={cashPhotoArtifactId}
            photoCaptureBusy={cashPhotoCaptureBusy}
            photoCaptureError={cashPhotoCaptureError}
            requireCameraCapture={!isShowcase}
            onCountedChange={(next) => {
              if (liveCashDropCurrency === null) return;
              setCashCountedByRoute((prev) => ({
                routeRunId: activeRouteRunId,
                byCurrency: {
                  ...(prev.routeRunId === activeRouteRunId ? prev.byCurrency : {}),
                  [liveCashDropCurrency]: next,
                },
              }));
              if (next !== cashCountedEffective) {
                setCashPhoto((photo) =>
                  photo?.countedAmount === null || photo?.currency !== liveCashDropCurrency
                    ? photo
                    : null,
                );
                setCashPhotoCaptureError(null);
              }
            }}
            onSupervisorChange={(next) => {
              if (liveCashDropCurrency === null) return;
              setCashSupervisorByRoute((prev) => ({
                routeRunId: activeRouteRunId,
                byCurrency: {
                  ...(prev.routeRunId === activeRouteRunId ? prev.byCurrency : {}),
                  [liveCashDropCurrency]: next,
                },
              }));
            }}
            onCapturePhoto={registerCashDropArtifact}
            onSubmit={() => {
              if (
                cashDropSubmitInFlightRef.current ||
                signCashDropMutation.isPending ||
                cashDropReadbackPending
              ) {
                return;
              }
              const countedSar = cashCountedEffective;
              const targetCurrency = liveCashDropCurrency;
              const expectedAmount = liveCashDropExpected;
              const supervisor = cashSupervisorEffective.trim();
              const photoId = countedSar !== expectedAmount ? cashPhotoArtifactId : null;
              if (countedSar === null || targetCurrency === null) return;
              cashDropSubmitInFlightRef.current = true;
              setCashDropReadbackPending(true);
              try {
                signCashDropMutation.mutate(
                  {
                    p_expected_amount: expectedAmount,
                    p_actual_amount: countedSar,
                    p_currency: targetCurrency,
                    p_route_run_id: activeRouteRunId,
                    // Variance writes require a supervisor name + photo id;
                    // pass-through preserves the migration's CHECK contract.
                    p_supervisor_name: supervisor.length > 0 ? supervisor : null,
                    // Variance photo evidence must be the persisted artifact id
                    // returned by register_mobile_artifact_v1.
                    p_photo_id: photoId,
                  },
                  {
                    onSuccess: async (write) => {
                      try {
                        const [cashDropReadback] = await Promise.all([
                          cashDropRpc.refetch(),
                          eorRpc.refetch(),
                        ]);
                        const confirmedDrop = cashDropReadback.data?.lastDrop ?? null;
                        if (
                          !isShowcase &&
                          !mobileV2CashDropMatchesWrite(
                            confirmedDrop,
                            write,
                            expectedAmount,
                            countedSar,
                            photoId,
                          )
                        ) {
                          setToast({
                            id: `cd-readback-err-${Date.now()}`,
                            message: strings.cashDrop.confirmationMismatch,
                            kind: "danger",
                          });
                          return;
                        }
                        recordVerifiedCashDrop(
                          confirmedDrop ?? {
                            decisionLogId: write.decision_log_id,
                            state: write.state ?? (countedSar === expectedAmount ? "balanced" : "variance"),
                            expectedSar: expectedAmount,
                            actualSar: countedSar,
                            varianceSar: countedSar - expectedAmount,
                            currency: targetCurrency,
                            supervisorName: supervisor.length > 0 ? supervisor : null,
                            photoId,
                            photoArtifactRegistered: photoId !== null,
                            submittedAt: new Date().toISOString(),
                          },
                          targetCurrency,
                        );
                        setToast({
                          id: `cd-sub-${Date.now()}`,
                          message: strings.cashDrop.submitted.replace("{amount}", () =>
                            isolateFieldOpsValue(formatMobileV2CurrencyCompact(countedSar, targetCurrency, { locale: ctx.locale }))
                          ),
                          kind: "success",
                        });
                        setCashSupervisorByRoute((prev) => ({
                          routeRunId: activeRouteRunId,
                          byCurrency: {
                            ...(prev.routeRunId === activeRouteRunId ? prev.byCurrency : {}),
                            [targetCurrency]: "",
                          },
                        }));
                        setCashPhoto((photo) => (photo?.currency === targetCurrency ? null : photo));
                        setCashPhotoCaptureError(null);
                      } catch {
                        setToast({
                          id: `cd-readback-err-${Date.now()}`,
                          message: strings.cashDrop.confirmationMismatch,
                          kind: "danger",
                        });
                      } finally {
                        releaseCashDropSubmitLock();
                      }
                    },
                    onError: (err) => {
                      try {
                        if (isMobileV2WriteQueued(err)) {
                          setToast({
                            id: `cd-queued-${Date.now()}`,
                            message: strings.delivered.waitingToSend,
                            kind: "info",
                          });
                          setCashSupervisorByRoute((prev) => ({
                            routeRunId: activeRouteRunId,
                            byCurrency: {
                              ...(prev.routeRunId === activeRouteRunId ? prev.byCurrency : {}),
                              [targetCurrency]: "",
                            },
                          }));
                          setCashPhoto((photo) => (photo?.currency === targetCurrency ? null : photo));
                          setCashPhotoCaptureError(null);
                          return;
                        }
                        setToast({
                          id: `cd-err-${Date.now()}`,
                          message: strings.cashDrop.submitFailed,
                          kind: "danger",
                        });
                      } finally {
                        releaseCashDropSubmitLock();
                      }
                    },
                  },
                );
              } catch (err) {
                releaseCashDropSubmitLock();
                throw err;
              }
            }}
          />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-hold" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(holdRpc)}
            isError={holdRpc.isError}
            errorMessage={formatMobileV2UserError(holdRpc.error, strings.rpcErrors.holds, strings.routeReadAccess.title)}
            onRetry={() => { void holdRpc.refetch(); }}
          >
          <MobileV2HoldQueueScreen
            theme={ctx.theme}
            locale={ctx.locale}
            items={holdResolved.size > 0 ? liveHold.filter((h) => !holdResolved.has(h.id)) : liveHold}
            latestDecision={holdDecisionReadback}
            resolving={holdDecisionReadbackPending}
            readbackError={holdDecisionReadbackError}
            onResolve={(id, action) => {
              // F13 fix: the discard (destroy) branch requires a non-empty
              // operator note per the migration CHECK. Previously a
              // hardcoded preview sentinel ("Destroyed via mobile-v2
              // preview") was sent in production. Destroy now opens a
              // real note sheet (`holdNoteSheet`) that captures the
              // operator's note before the write; requeue / rto carry no
              // note and apply directly.
              if (action === "destroy") {
                setHoldNoteText("");
                setHoldNoteSheet({ holdId: id, parcel: liveHold.find((item) => item.id === id)?.parcel ?? strings.riderToday.kind.parcel });
                return;
              }
              applyHoldDecision(id, action, null);
            }}
          />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-hub-pickup" ? (
          (() => {
            const remainingQueue = liveHubPickup.filter((q) => !hubPickupResolved.has(q.id));
            const activeId = hubPickupActiveId !== null && remainingQueue.some((q) => q.id === hubPickupActiveId)
              ? hubPickupActiveId
              : (remainingQueue[0]?.id ?? null);
            return (
              <MobileV2ListStateView
                theme={ctx.theme}
                locale={ctx.locale}
                isLoading={isMobileV2ListLoading(hubPickupRpc)}
                isError={hubPickupRpc.isError}
                errorMessage={formatMobileV2UserError(hubPickupRpc.error, strings.rpcErrors.pickupQueue, strings.routeReadAccess.title)}
                onRetry={() => { void hubPickupRpc.refetch(); }}
              >
              <MobileV2HubPickupScreen
                theme={ctx.theme}
                locale={ctx.locale}
                queue={remainingQueue}
                currency={tenantCurrency}
                activeId={activeId}
                otp={hubPickupOtp}
                onSelect={(id) => {
                  setHubPickupActiveId(id);
                  setHubPickupOtp("");
                }}
                onOtpChange={setHubPickupOtp}
                onRefreshQueue={() => { void hubPickupRpc.refetch(); }}
                retryingCode={retryHubPickupCodeMutation.isPending}
                releasing={releaseHubPickupMutation.isPending}
                onRetryCode={(item) => {
                  if (retryHubPickupCodeMutation.isPending || releaseHubPickupMutation.isPending) return;
                  if (!online) {
                    setToast({ id: `hp-offline-${Date.now()}`, message: strings.hubPickup.connectToRetry, kind: "danger" });
                    return;
                  }
                  setHubPickupOtp("");
                  retryHubPickupCodeMutation.mutate(item, {
                    onSuccess: (queued) => setToast({
                      id: `hp-retry-${Date.now()}`,
                      message: queued ? strings.hubPickup.codeQueued : strings.hubPickup.retryFailed,
                      kind: queued ? "info" : "danger",
                    }),
                    onError: (error) => setToast({
                      id: `hp-retry-${Date.now()}`,
                      message: hubPickupCodeErrorMessage(error, localeCode),
                      kind: "danger",
                    }),
                    onSettled: () => { void hubPickupRpc.refetch(); },
                  });
                }}
                onRelease={() => {
                  if (activeId === null || releaseHubPickupMutation.isPending) return;
                  if (!online) {
                    setToast({ id: `hp-offline-${Date.now()}`, message: strings.hubPickup.connectToRelease, kind: "danger" });
                    return;
                  }
                  const code = normalizeFieldOpsDigits(hubPickupOtp);
                  if (!/^[0-9]{6}$/.test(code)) {
                    setToast({
                      id: `hp-err-${Date.now()}`,
                      message: formatFieldOpsTemplate(strings.hubPickupScreen.enterCode, { digits: headerNumber(6) }, ctx.locale),
                      kind: "danger",
                    });
                    return;
                  }
                  releaseHubPickupMutation.mutate(
                    { p_queue_id: activeId, p_otp: code },
                    {
                      onSuccess: () => {
                        setHubPickupResolved((prev) => {
                          const next = new Set(prev);
                          next.add(activeId);
                          return next;
                        });
                        setHubPickupActiveId(null);
                        setHubPickupOtp("");
                        setToast({
                          id: `hp-rel-${Date.now()}`,
                          message: strings.hubPickupScreen.released,
                          kind: "success",
                        });
                        void hubPickupRpc.refetch();
                      },
                      onError: (err) => {
                        setHubPickupOtp("");
                        const code = (err as Error & { code?: string }).code;
                        setToast({
                          id: `hp-err-${Date.now()}`,
                          message: code === "pickup_verification_denied" || code === "28000"
                            ? strings.hubPickup.releaseDenied
                            : formatMobileV2UserError(err, strings.hubPickup.releaseFailed, strings.routeReadAccess.title),
                          kind: "danger",
                        });
                        void hubPickupRpc.refetch();
                      },
                    },
                  );
                }}
              />
              </MobileV2ListStateView>
            );
          })()
        ) : activeTabId === "mobile-returns" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(returnsRpc)}
            isError={returnsRpc.isError}
            errorMessage={formatMobileV2UserError(returnsRpc.error, strings.rpcErrors.returns, strings.routeReadAccess.title)}
            onRetry={() => { void returnsRpc.refetch(); }}
          >
          <MobileV2ReturnsScreen
            theme={ctx.theme}
            failed={isShowcase ? liveReturns.failed : liveReturns.failed.map((row) => ({
              ...row,
              failReason: resolveMobileV2ReturnReasonLabel(row.failReason, strings, podPolicy.failReasons),
            }))}
            returned={liveReturns.returned}
            latestReturn={returnsLatestReadback}
            returningStopId={returningStopId}
            codCollected={liveReturns.codCollected}
            currency={liveReturns.currency}
            onMarkReturned={(id) => {
              const beforeWrite = liveReturns.failed.find((s) => s.id === id) ?? null;
              setReturningStopId(id);
              markReturnReceivedMutation.mutate(
                { p_stop_id: id },
                {
                  onSuccess: async (write) => {
                    if (isShowcase) {
                      setReturnsOverride((cur) => {
                        const base = cur ?? { failed: rpcReturns.failed, returned: rpcReturns.returned };
                        const failed = base.failed.filter((s) => s.id !== id);
                        const moved = base.failed.find((s) => s.id === id);
                        const returned = moved !== undefined
                          ? [
                              Object.freeze({
                                id: `RTO-${moved.id.slice(0, 8)}`,
                                stopId: moved.id,
                                customer: moved.customer,
                                parcels: moved.parcels,
                              }) as MobileV2ReturnsRtoStop,
                              ...base.returned,
                            ]
                          : base.returned;
                        return Object.freeze({
                          failed: Object.freeze(failed),
                          returned: Object.freeze(returned),
                        });
                      });
                    }
                    let readback: Awaited<ReturnType<typeof returnsRpc.refetch>>;
                    try {
                      readback = await returnsRpc.refetch();
                    } catch (err) {
                      setReturnsLatestReadback(null);
                      setToast({
                        id: `rto-readback-err-${Date.now()}`,
                        message: formatMobileV2UserError(err, strings.rpcErrors.returnConfirmationFailed, strings.routeReadAccess.title),
                        kind: "danger",
                      });
                      return;
                    }
                    const returned = findMobileV2ReturnedStopAfterMark(
                      readback.data?.returned ?? [],
                      write,
                      id,
                    );
                    if (!isShowcase && returned === null) {
                      setReturnsLatestReadback(null);
                      setToast({
                        id: `rto-readback-err-${Date.now()}`,
                        message: strings.returnsScreen.confirmationMismatch,
                        kind: "danger",
                      });
                      return;
                    }
                    const resolvedReturned =
                      returned ??
                      (beforeWrite === null
                        ? null
                        : {
                            id: `RTO-${id.slice(0, 8)}`,
                            stopId: id,
                            customer: beforeWrite.customer,
                            parcels: beforeWrite.parcels,
                          });
                    if (resolvedReturned !== null) {
                      setReturnsLatestReadback({
                        decisionLogId: write.decision_log_id,
                        stopId: id,
                        returnedId: resolvedReturned.id,
                        customer: resolvedReturned.customer,
                        parcels: resolvedReturned.parcels,
                      });
                    }
                    setToast({ id: `rto-${Date.now()}`, message: strings.stop.returnRecorded, kind: "success" });
                    setReturningStopId(null);
                  },
                  onError: (err) => {
                    setReturningStopId(null);
                    if (isMobileV2WriteQueued(err)) {
                      setToast({
                        id: `rto-queued-${Date.now()}`,
                        message: strings.delivered.waitingToSend,
                        kind: "info",
                      });
                      return;
                    }
                    setToast({
                      id: `rto-err-${Date.now()}`,
                      message: formatMobileV2UserError(err, strings.rpcErrors.returnFailed, strings.routeReadAccess.title),
                      kind: "danger",
                    });
                  },
                  onSettled: () => {
                    setReturningStopId(null);
                  },
                },
              );
            }}
            onScanPress={() => {
              // B1 fix: open the REAL scan screen for the return-desk
              // scan instead of a no-op toast.
              setActiveTabId("mobile-scan");
            }}
            onCashDropPress={() => setActiveTabId("mobile-cash-drop")}
          />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-wallet" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(walletRpc)}
            isError={walletRpc.isError}
            errorMessage={formatMobileV2UserError(walletRpc.error, strings.rpcErrors.wallet, strings.routeReadAccess.title)}
            onRetry={() => { void walletRpc.refetch(); }}
          >
          <MobileV2WalletScreen
            theme={ctx.theme}
            wallet={liveWallet.wallet}
            currency={liveWallet.wallet.currency}
            week={liveWallet.week}
            breakdown={liveWallet.breakdown}
            latestWithdrawal={liveWallet.latestWithdrawal ?? null}
            locale={ctx.locale}
            timeZone={props.timeZone}
            withdrawDisabled={liveWallet.wallet.balanceSar <= 0 || requestWithdrawMutation.isPending}
            onWithdrawPress={() => {
              const amount = Math.floor(liveWallet.wallet.balanceSar);
              if (amount <= 0) {
                setToast({
                  id: `wd-empty-${Date.now()}`,
                  message: strings.walletScreen.noBalance,
                  kind: "warning",
                });
                return;
              }
              requestWithdrawMutation.mutate(
                { p_amount_sar: amount },
                {
                  onSuccess: async (write) => {
                    const walletReadback = await walletRpc.refetch();
                    if (
                      !isShowcase &&
                      !mobileV2WalletWithdrawalMatchesWrite(
                        walletReadback.data?.latestWithdrawal ?? null,
                        write,
                        amount,
                      )
                    ) {
                      setToast({
                        id: `wd-readback-err-${Date.now()}`,
                        message: strings.walletScreen.confirmationMismatch,
                        kind: "danger",
                      });
                      return;
                    }
                    setToast({
                      id: `wd-${Date.now()}`,
                      message: formatFieldOpsTemplate(strings.walletScreen.withdrawalRequested, { amount: walletAmount(amount) }, ctx.locale),
                      kind: "success",
                    });
                  },
                  onError: (err) => {
                    if (isMobileV2WriteQueued(err)) {
                      setToast({
                        id: `wd-queued-${Date.now()}`,
                        message: strings.delivered.waitingToSend,
                        kind: "info",
                      });
                      return;
                    }
                    setToast({
                      id: `wd-err-${Date.now()}`,
                      message: formatMobileV2UserError(err, strings.rpcErrors.withdrawalFailed, strings.routeReadAccess.title),
                      kind: "danger",
                    });
                  },
                },
              );
            }}
            onStatementPress={() =>
              // B1 fix: share the resolved earnings statement via the OS
              // share sheet (a real device action) instead of a no-op
              // "Statement PDF (preview)" toast. A server-rendered PDF
              // export is a separate follow-up; the statement text here
              // is composed from the live wallet breakdown rows.
              runIntent(
                () =>
                  shareMobileV2Text(
                    [
                      strings.walletScreen.statementHeading,
                      formatFieldOpsTemplate(strings.walletScreen.statementBalance, { amount: walletAmount(liveWallet.wallet.balanceSar) }, ctx.locale),
                      formatFieldOpsTemplate(strings.walletScreen.statementWeek, { amount: walletAmount(liveWallet.wallet.weekToDateSar) }, ctx.locale),
                      ...liveWallet.breakdown.map(
                        (row) => formatFieldOpsTemplate(strings.walletScreen.statementRow, { ...describeWalletEntry(row, ctx.locale), amount: walletAmount(row.sar) }, ctx.locale),
                      ),
                    ].join("\n"),
                    strings.walletScreen.statementTitle,
                  ),
                { success: strings.walletScreen.statementShared },
              )
            }
          />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-pre-shift" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={livePreShiftCadence === null && !onboardingReadbackRpc.isError}
            isError={onboardingReadbackRpc.isError}
            errorMessage={formatMobileV2UserError(onboardingReadbackRpc.error, strings.rpcErrors.preShift, strings.routeReadAccess.title)}
            onRetry={() => { void onboardingReadbackRpc.refetch(); }}
          >
            {livePreShiftCadence === null ? null : <MobileV2PreShiftGateScreen
              theme={ctx.theme}
              locale={ctx.locale}
              shiftId={preShiftShiftId ?? "not-started"}
              stopCount={routeTotalStops}
              blockers={livePreShiftBlockers}
              cadence={livePreShiftCadence}
              checkTotal={5 + (preShiftChecks.items.length > 0 ? 1 : 0) + (livePreShiftCadence.healthAttestation ? 1 : 0)}
              healthOk={preShiftHealthOk}
              onToggleHealth={(next) => {
                setPreShiftHealthOk(next);
                setPreShiftReadbackError(null);
                setPreShiftVerifiedReadback(null);
              }}
              onOpenBlocker={handleOpenPreShiftBlocker}
              onStart={handleStartPreShift}
              submitting={passPreShiftGateMutation.isPending || preShiftReadbackPending}
              readbackError={preShiftReadbackError}
              latestReadback={isShowcase
                ? preShiftVerifiedReadback ?? onboardingReadbackRpc.data?.latestPreShift ?? null
                : preShiftCleared ? latestPreShiftReadback : null}
              nextStep={isShowcase || !preShiftCleared
                ? undefined
                : props.driverShift !== undefined && props.driverShift.activeOpsSessionId === null
                  ? { label: strings.preShiftGateScreen.nextStartShift, onPress: () => setActiveTabId("mobile-more") }
                  : { label: strings.preShiftGateScreen.nextToday, onPress: () => setActiveTabId("mobile-today") }}
            />}
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-pre-shift-checklist" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(onboardingReadbackRpc)}
            isError={onboardingReadbackRpc.isError}
            errorMessage={formatMobileV2UserError(onboardingReadbackRpc.error, strings.rpcErrors.preShift, strings.routeReadAccess.title)}
            onRetry={() => { void onboardingReadbackRpc.refetch(); }}
          >
            <MobileV2PreShiftChecklistScreen
              theme={ctx.theme}
              locale={ctx.locale}
              items={preShiftChecks.items}
              checkedIds={preShiftChecks.checkedIds}
              onToggle={preShiftChecks.toggle}
              onConfirm={() => setActiveTabId("mobile-pre-shift")}
              onReportProblem={() => openIncidentSheet(null)}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-cleaning" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={!isShowcase && isMobileV2ListLoading(onboardingReadbackRpc)}
            isError={onboardingReadbackRpc.isError}
            errorMessage={formatMobileV2UserError(onboardingReadbackRpc.error, strings.rpcErrors.cleaning, strings.routeReadAccess.title)}
            onRetry={() => { void onboardingReadbackRpc.refetch(); }}
          >
            <MobileV2CleaningScreen
              theme={ctx.theme}
              locale={ctx.locale}
              items={liveCleaningItems}
              checkedIds={cleaningCheckedIds}
              photoCaptured={cleaningPhotoArtifact !== null}
              photoStamp={cleaningPhotoArtifact?.capturedAt ?? (isShowcase ? MOBILE_V2_PREVIEW_CLEANING.photoStamp : undefined)}
              requireCameraCapture={!isShowcase}
              captureBusy={cleaningPhotoRegistering}
              captureError={cleaningCaptureError}
              submitting={recordCleaningMutation.isPending || cleaningReadbackPending}
              readbackError={cleaningReadbackError}
              latestReadback={cleaningVerifiedReadback ?? onboardingReadbackRpc.data?.latestCleaning ?? null}
              onToggleItem={(id) => {
                setCleaningCheckedIds((prev) =>
                  prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id],
                );
                setCleaningReadbackError(null);
                setCleaningVerifiedReadback(null);
              }}
              onCapturePhoto={handleCleaningPhotoCapture}
              onSubmit={handleSubmitCleaning}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-kyc-id" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={!isShowcase && isMobileV2ListLoading(onboardingReadbackRpc)}
            isError={onboardingReadbackRpc.isError}
            errorMessage={formatMobileV2UserError(onboardingReadbackRpc.error, strings.rpcErrors.documents, strings.routeReadAccess.title)}
            onRetry={() => { void onboardingReadbackRpc.refetch(); }}
          >
            <MobileV2KycDocsScreen
              theme={ctx.theme}
              docs={liveKycDocs}
              busyKey={kycBusyKey}
              onScan={handleSubmitKycDoc}
              onUpload={isShowcase ? handleSubmitKycDoc : undefined}
              requireCameraCapture={!isShowcase}
              captureError={kycDocCaptureError}
              onContinue={() => setActiveTabId("mobile-kyc-vehicle")}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-kyc-vehicle" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={!isShowcase && isMobileV2ListLoading(onboardingReadbackRpc)}
            isError={onboardingReadbackRpc.isError}
            errorMessage={onboardingReadbackRpc.error ? formatMobileV2UserError(onboardingReadbackRpc.error, strings.rpcErrors.vehicle, strings.routeReadAccess.title) : kycVehicleError ?? undefined}
            onRetry={() => { void onboardingReadbackRpc.refetch(); }}
          >
            <MobileV2KycVehicleScreen
              theme={ctx.theme}
              istimaraStatus={kycIstimaraStatus}
              plate={kycVehiclePlate}
              vin={kycVehicleVin}
              year={kycVehicleYear}
              model={kycVehicleModel}
              onScanIstimara={handleIstimaraCapture}
              onUploadIstimara={isShowcase
                ? () => setKycVehicleError(strings.kycVehicleScreen.captureRequired)
                : undefined}
              onPlateChange={setKycVehiclePlate}
              onVinChange={setKycVehicleVin}
              onYearChange={setKycVehicleYear}
              onModelChange={setKycVehicleModel}
              onSubmit={handleSubmitKycVehicle}
              requireCameraCapture={!isShowcase}
              captureBusy={kycIstimaraRegistering}
              captureError={kycVehicleError}
              submitting={submitKycVehicleMutation.isPending || kycVehicleReadbackPending}
              readbackError={kycVehicleError}
              latestReadback={latestVehicleReadback}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-kyc-vehicle-photos" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={!isShowcase && isMobileV2ListLoading(onboardingReadbackRpc)}
            isError={onboardingReadbackRpc.isError}
            errorMessage={formatMobileV2UserError(onboardingReadbackRpc.error, strings.rpcErrors.vehiclePhotos, strings.routeReadAccess.title)}
            onRetry={() => { void onboardingReadbackRpc.refetch(); }}
          >
            <MobileV2KycVehiclePhotosScreen
              theme={ctx.theme}
              angles={liveVehicleAngles}
              capturedAngleIds={liveCapturedVehicleAngleIds}
              requireCameraCapture={!isShowcase}
              captureBusyAngleId={vehiclePhotoBusyAngleId}
              captureError={vehiclePhotoCaptureError}
              submitting={submitVehiclePhotosMutation.isPending || vehiclePhotosReadbackPending}
              readbackError={vehiclePhotosReadbackError}
              latestReadback={latestVehiclePhotoReadback}
              unsavedPhotos={!isShowcase && (
                Object.keys(vehiclePhotoArtifacts).length > 0 || latestVehiclePhotoReadback?.state === "rejected"
              )}
              onSnap={handleVehiclePhotoCapture}
              onSubmit={handleSubmitVehiclePhotos}
              onContinue={() => setActiveTabId("mobile-cleaning")}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-today" ? (
          // #600: Today values come from the route read (fieldopsSurfaceQuery:
          // live projection, or the showcase fixture), with its list states.
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(routeRpc)}
            isError={routeRpc.isError}
            errorMessage={formatMobileV2UserError(routeRpc.error, strings.liveReads.todayLoadFailed)}
            retryLabel={strings.liveReads.retry}
            onRetry={() => { void routeRpc.refetch(); }}
          >
          {routeRpc.data !== undefined ? (
          <MobileV2TodayScreen
            theme={ctx.theme}
            locale={ctx.locale}
            {...selectMobileV2TodayTabProps(routeRpc.data, isShowcase, liveTodayBlockers)}
            assignmentEntry={assignmentEntry}
            breakEntry={comms.breakEntry}
            onOpenPreShift={() => {
              // Route to the Mobile V2 pre-shift gate only when
              // ui_navigation exposes it for this role/capability set.
              const preShift = resolvedNav
                .flatMap((s) => s.items)
                .find((i) => resolveMobileV2NavigationTargetId(i) === "mobile-pre-shift");
              if (preShift !== undefined) {
                setActiveTabId(resolveMobileV2NavigationTargetId(preShift));
                return;
              }
              setToast({
                id: `pre-${Date.now()}`,
                message: strings.preShiftGateScreen.openFromTasks,
                kind: "info",
              });
            }}
            onShowLateStops={() => {
              applyRouteView({ ...routeSavedViews.views[0]!, statusFilter: ["sla"] });
              setRouteSearch("");
              setActiveTabId("mobile-route");
            }}
            onReportProblem={() => openIncidentSheet(null)}
            onMessageDispatch={comms.inbox?.messageDispatch}
            onContinueStop={(id) => {
              // Live stop ids are task ids (`stop:<uuid>`); the stop tab keys on the uuid.
              setActiveStopId(id.startsWith("stop:") ? id.slice("stop:".length) : id);
              setActiveTabId("mobile-stop");
            }}
          />
          ) : null}
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-lookup" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(lookupRpc)}
            isError={lookupRpc.isError}
            errorMessage={formatMobileV2UserError(lookupRpc.error, strings.rpcErrors.lookup, strings.routeReadAccess.title)}
            onRetry={() => { void lookupRpc.refetch(); }}
          >
          <MobileV2LookupScreen
            theme={ctx.theme}
            locale={ctx.locale}
            timeZone={props.timeZone}
            records={liveLookup.records}
            recent={[...lookupRecentExtras, ...liveLookup.recent]}
            query={lookupQuery}
            onQueryChange={setLookupQuery}
            onScanPress={() => {
              // B1 fix: open the REAL scan screen (mobile-scan /
              // loader-scan) instead of a no-op "scanner opened" toast.
              // The loader-scan screen is the shell's actual barcode
              // capture surface.
              setActiveTabId("mobile-scan");
            }}
            onOpenRecord={(r) => {
              const lookupStopId = isShowcase ? activeStopId : resolveMobileV2LookupStopId(r.parcel, tasksRpc.data ?? []);
              const lookupPickup = r.kind === "pickup" ? livePickups.find((p) => p.wb === r.parcel || p.id === r.id) : undefined;
              if (lookupPickup === undefined && lookupStopId === null) {
                setToast({ id: `lookup-${Date.now()}`, message: strings.lookupScreen.notOnRoute, kind: "info" });
                return;
              }
              // Persist into recent-lookups state, then navigate by kind.
              setLookupRecentExtras((prev) => {
                if (prev.some((x) => x.wb === r.parcel)) return prev;
                const entry = {
                  wb: r.parcel,
                  customer: r.customer,
                  stage: r.status,
                  atIso: new Date().toISOString(),
                };
                return [entry, ...prev].slice(0, 5);
              });
              setToast({ id: `open-${Date.now()}`, message: formatFieldOpsTemplate(strings.shell.opening, { item: r.parcel }, ctx.locale), kind: "info" });
              if (lookupPickup !== undefined) {
                setActivePickupId(lookupPickup.id);
                setActiveTabId("mobile-pickup-detail");
                return;
              }
              if (lookupStopId !== null) setActiveStopId(lookupStopId);
              setActiveTabId("mobile-stop");
            }}
            onOpenRecent={(r) => {
              setLookupQuery(r.wb);
            }}
          />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-sortation" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(sortationRpc)}
            isError={sortationRpc.isError}
            errorMessage={formatMobileV2UserError(sortationRpc.error, strings.rpcErrors.sortation, strings.routeReadAccess.title)}
            onRetry={() => { void sortationRpc.refetch(); }}
          >
          <MobileV2SortationScreen
            theme={ctx.theme}
            locale={ctx.locale}
            bays={liveSortation.bays}
            recent={liveSortation.recent}
            inductedThisSession={liveSortation.inductedThisSession + sortationInductedBoost}
            throughputPerHour={liveSortation.throughputPerHour}
            minutesElapsed={liveSortation.minutesElapsed}
            onScanInduct={() => {
              // F4 fix: sortation scan-induct synthesizes a tracking
              // number, so it must NEVER fabricate a production
              // induction. The `?v2=preview` showcase inducts a demo
              // parcel; the production native shell surfaces honest
              // guidance (real scanning is the device camera/handheld).
              if (!isShowcase && activeRole === "loader") {
                if (resolveFieldopsInductionBay(loaderTodayRpc) === "") hub.chooseBay();
                else hub.openScan({ bay: null, action: "sort", returnTab: "mobile-sortation" });
                return;
              }
              if (!isShowcase) {
                setToast({
                  id: `sort-scan-${Date.now()}`,
                  message: strings.sortationScreen.useScanner,
                  kind: "info",
                });
                return;
              }
              const tracking = `DLX-PREVIEW-${Date.now()}`;
              // Showcase-only path (the `!isShowcase` guard above returns
              // early in the production native shell). `liveLoaderToday`
              // here is the preview fixture, so `bay` is the fixture's
              // demo bay — a legitimate showcase value, never a live write.
              inductParcelMutation.mutate(
                { p_bay: liveLoaderToday.bay, p_tracking_number: tracking },
                {
                  onSuccess: () => {
                    setSortationInductedBoost((n) => n + 1);
                    setToast({
                      id: `sort-${Date.now()}`,
                      message: formatFieldOpsTemplate(strings.sortationScreen.inducted, { count: headerNumber(liveSortation.inductedThisSession + sortationInductedBoost + 1) }, ctx.locale),
                      kind: "success",
                    });
                  },
                  onError: (err) => {
                    if (isMobileV2WriteQueued(err)) {
                      setToast({
                        id: `sort-queued-${Date.now()}`,
                        message: strings.delivered.waitingToSend,
                        kind: "info",
                      });
                      return;
                    }
                    setToast({
                      id: `sort-err-${Date.now()}`,
                      message: formatMobileV2UserError(err, strings.rpcErrors.sortationFailed, strings.routeReadAccess.title),
                      kind: "danger",
                    });
                  },
                },
              );
            }}
            onOpenBay={(b) => activeRole === "loader" ? hub.openBay(b.id, "mobile-sortation") :
              setToast({
                id: `bay-${Date.now()}`,
                message: formatFieldOpsTemplate(strings.sortationScreen.baySummary, { bay: formatMobileV2Bay(b.id, ctx.locale), label: b.label, count: headerNumber(b.count), capacity: headerNumber(b.capacity) }, ctx.locale),
                kind: "info",
              })
            }
            query={sortationQuery}
            onQueryChange={setSortationQuery}
          />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-trip-detail" ? (
          (() => {
            const base = findOpenTrip();
            if (base === undefined) return renderMissingTrip();
            const stageOverride = isShowcase ? tripStageOverrides.get(base.id) : undefined;
            const tr = stageOverride !== undefined ? { ...base, stage: stageOverride } : base;
            return (
              <MobileV2TripDetailScreen
                theme={ctx.theme}
                locale={ctx.locale}
                trip={tr}
                isAdvancingStage={tripStageReadbackPending}
                onAdvanceStage={(next) => {
                  advanceTripStageWithReadback({
                    trip: base,
                    nextStage: next,
                    sealNo: null,
                    successMessage: formatFieldOpsTemplate(strings.trips.advancedTo, { stage: strings.trips.stage[next] }, ctx.locale),
                  });
                }}
                onScanSeal={() => openTripSealSheet(base)}
                onScanManifest={() => {
                  // B1 fix: manifest-scan is the `loading` trip stage —
                  // advance the trip into `loading` so the manifest
                  // reconcile is recorded (previously a no-op toast).
                  advanceTripStageWithReadback({
                    trip: base,
                    nextStage: "loading",
                    sealNo: null,
                    successMessage: strings.trips.manifestRecorded,
                  });
                }}
                onOpenManifest={hub.openTripManifest}
                onLiveNav={() => setActiveTabId("mobile-trip-nav")}
                onReportIncident={() => openIncidentSheet(null)}
                onClose={() => setActiveTabId("mobile-trips")}
              />
            );
          })()
        ) : activeTabId === "mobile-trips" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(tripsRpc)}
            isError={tripsRpc.isError}
            errorMessage={formatMobileV2UserError(tripsRpc.error, strings.rpcErrors.trips, strings.routeReadAccess.title)}
            onRetry={() => { void tripsRpc.refetch(); }}
          >
            <MobileV2TripsScreen
              theme={ctx.theme}
              locale={ctx.locale}
              trips={liveTrips}
              tab={tripsTab}
              onTabChange={setTripsTab}
              searchQuery={tripsQuery}
              onSearchChange={setTripsQuery}
              onScanSeal={sealReadyTrip === null ? undefined : () => openTripSealSheet(sealReadyTrip)}
              onOpenTrip={(tr) => {
                setActiveTripId(tr.id);
                setActiveTabId("mobile-trip-detail");
              }}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-pickup-detail" ? (
          (() => {
            const p = activePickupId === null ? livePickups[0] : livePickups.find((x) => x.id === activePickupId);
            if (p === undefined) {
              return (
                <MobileV2ListStateView
                  theme={ctx.theme}
                  locale={ctx.locale}
                  isLoading={isMobileV2ListLoading(pickupsRpc)}
                  isError={pickupsRpc.isError}
                  onRetry={() => { void pickupsRpc.refetch(); }}
                >
                  <MobileV2MissingRecordView
                    theme={ctx.theme}
                    message={strings.pickupDetail.notFound}
                    backLabel={strings.pickupDetail.doneBackToPickups}
                    onBack={() => setActiveTabId("mobile-pickups")}
                  />
                </MobileV2ListStateView>
              );
            }
            return (
              <MobileV2PickupDetailScreen
                theme={ctx.theme}
                locale={ctx.locale}
                pickup={p}
                onGo={() =>
                  runIntent(
                    () =>
                      p.latitude != null && p.longitude != null
                        ? openMobileV2Url(buildMobileV2MapsUrlFromCoords(p.latitude, p.longitude))
                        : openMobileV2Maps(
                            [p.address, p.area].filter((s) => s.length > 0).join(", "),
                          ),
                    { success: strings.shell.openingNavigation, missing: strings.pickupDetail.noAddress },
                  )
                }
                onBack={() => setActiveTabId("mobile-pickups")}
                onNote={() =>
                  runIntent(
                    () =>
                      shareMobileV2Text(
                        [
                          formatFieldOpsTemplate(strings.pickupDetail.noteHeading, { id: formatMobileV2HeaderCode(p.id, "PCK"), merchant: p.merchant }, ctx.locale),
                          p.address,
                          p.window,
                        ]
                          .filter((s) => s.length > 0)
                          .join("\n"),
                        formatFieldOpsTemplate(strings.pickupDetail.noteTitle, { id: formatMobileV2HeaderCode(p.id, "PCK") }, ctx.locale),
                      ),
                    { success: strings.pickupDetail.noteShared },
                  )
                }
                // #678: parcels go through the stop_parcel scan command in the
                // scan sheet; the count shows only what the pickups read-back returns.
                onScanParcel={stopScanTarget === "scan_sheet" ? () => {
                  setStopScanStatus(null);
                  setStopScanPickup({ id: p.id });
                  setStopScanSheetOpen(true);
                } : undefined}
                scanPolicyNotice={scanPolicyNotice}
                onAddManually={stopScanModes.includes("manual_entry") ? () => {
                  setStopScanStatus(null);
                  setStopScanPickup({ id: p.id, mode: "manual_entry" });
                  setStopScanSheetOpen(true);
                } : undefined}
                onConfirm={() => {
                  setPickupHandoffSheet(p);
                  setPickupHandoffQuantity(headerNumber(p.expectedQty));
                  setPickupHandoffContactName("");
                  setPickupHandoffNotes("");
                  setPickupHandoffReceiptContext(p.wb);
                }}
                onFail={() => {
                  setPickupFailureComposerSheet(p);
                  setPickupFailureReason("");
                  setPickupFailureNotes("");
                }}
              />
            );
          })()
        ) : activeTabId === "mobile-pickups" ? (
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(pickupsRpc)}
            isError={pickupsRpc.isError}
            errorMessage={formatMobileV2UserError(pickupsRpc.error, strings.rpcErrors.pickups, strings.routeReadAccess.title)}
            onRetry={() => { void pickupsRpc.refetch(); }}
          >
            {pickupsMapOpen ? (
              <MobileV2MapScreen
                theme={ctx.theme}
                locale={ctx.locale}
                {...projectMobileV2PickupMap(livePickups)}
                mapPolicy={mapPolicy}
                onSelectStop={openPickup}
              />
            ) : (
            <MobileV2PickupsScreen
              theme={ctx.theme}
              pickups={livePickups}
              query={pickupsQuery}
              onQueryChange={setPickupsQuery}
              tab={pickupsTab}
              onTabChange={setPickupsTab}
              onScanPress={() => {
                // B1 fix: open the REAL scan screen instead of a no-op
                // "Scanner opened" toast.
                setActiveTabId("mobile-scan");
              }}
              onOpenPickup={(p) => openPickup(p.id)}
              onOpenMap={() => setPickupsMapOpen(true)}
            />
            )}
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-loader-scan" || activeTabId === "mobile-scan" ? (
          <MobileV2LoaderScanScreen
            theme={ctx.theme}
            locale={ctx.locale}
            policy={loaderPolicy}
            mode={loaderMode}
            onChangeMode={setLoaderMode}
            activeActionKey={loaderActionKey}
            onChangeActionKey={setLoaderActionKey}
            contextLabels={{
              route: liveLoaderToday.routeLabel.length > 0 ? liveLoaderToday.routeLabel : undefined,
              bay: hub.scanBay ?? (liveLoaderToday.bay.length > 0 ? liveLoaderToday.bay : undefined),
            }}
            recentScans={loaderScans}
            // F4 fix: a sample scan makes up a tracking number, so only the
            // `?v2=preview` showcase gets one; the live app opens the camera.
            onSimulateScan={!isShowcase ? undefined : () => {
              const next = loaderScans.length + 1;
              const effectiveAction = resolveEffectiveLoaderAction(loaderPolicy, loaderActionKey);
              setLoaderScans([
                ...loaderScans,
                {
                  id: `ls-${Date.now()}`,
                  code: `DLX-LD-${1000 + next}`,
                  action: effectiveAction,
                  mode: loaderMode,
                  status: "ok",
                  time: clock.format(new Date()),
                },
              ]);
            }}
            onBarcodeEntry={(barcode) => {
              const effectiveAction = resolveEffectiveLoaderAction(loaderPolicy, loaderActionKey);
              const draft = createMobileV2LoaderBarcodeScanEntry({
                barcode,
                time: clock.format(new Date()),
                existingScans: loaderScans,
                scanIndex: loaderScanIndexRef.current,
                action: effectiveAction,
                mode: loaderMode,
              });
              if (draft.kind === "empty") {
                setToast({
                  id: `loader-barcode-empty-${Date.now()}`,
                  message: strings.loaderScan.barcodePlaceholder,
                  kind: "warning",
                });
                return;
              }
              if (draft.kind === "duplicate") {
                setToast({
                  id: `loader-barcode-duplicate-${Date.now()}`,
                  message: formatFieldOpsTemplate(strings.loaderScan.duplicateCode, { code: draft.code }, ctx.locale),
                  kind: "warning",
                });
                return;
              }
              loaderScanIndexRef.current.add(draft.entry.code.trim().toUpperCase());
              setLoaderScans((current) => [...current, draft.entry]);
            }}
            onUndoLast={() => {
              setLoaderScans((current) => {
                const next = current.slice(0, -1);
                loaderScanIndexRef.current = new Set(createMobileV2LoaderScanIndex(next));
                return next;
              });
            }}
            onSubmit={() => {
              const effectiveAction = resolveEffectiveLoaderAction(loaderPolicy, loaderActionKey);
              const action = loaderPolicy.actions.find((candidate) => candidate.key === effectiveAction);
              const actionLabel = action ? loaderActionLabel(action, strings) : strings.loaderScan.confirmed;
              const submitRpc = getLoaderActionSubmitRpc(loaderPolicy, effectiveAction);
              const actionConfirmed = (count: number): string =>
                formatFieldOpsTemplate(
                  selectFieldOpsPluralForm(strings.loaderScan, "actionConfirmed", ctx.locale, count),
                  { action: actionLabel, count: headerNumber(count) },
                  ctx.locale,
                );
              emitMobileV2TraceEvent("loader.submit.press", {
                action: effectiveAction,
                submitRpc,
                scanCount: loaderScans.length,
              });
              if (submitRpc === null) {
                emitMobileV2TraceEvent("loader.submit.blocked", {
                  action: effectiveAction,
                  reason: "missing_submit_rpc",
                });
                setToast({
                  id: `loader-action-${Date.now()}`,
                  message: formatFieldOpsTemplate(strings.shell.actionUnavailable, { action: actionLabel }, ctx.locale),
                  kind: "warning",
                });
                return;
              }
              if (submitRpc === "record_scan_event_v1" && effectiveAction === "load") {
                if (recordRouteLoadScanMutation.isPending || routeLoadScanReadbackPending) {
                  emitMobileV2TraceEvent("loader.submit.blocked", {
                    action: effectiveAction,
                    reason: "route_load_busy",
                  });
                  setToast({
                    id: `route-load-busy-${Date.now()}`,
                    message: strings.loaderScan.confirmingLoad,
                    kind: "info",
                  });
                  return;
                }
                const pendingScans = loaderScans.filter((scan) => !isMobileV2LoaderReadbackScanEntry(scan));
                if (pendingScans.length === 0) {
                  emitMobileV2TraceEvent("loader.submit.blocked", {
                    action: effectiveAction,
                    reason: "no_pending_scans",
                  });
                  setToast({
                    id: `route-load-no-pending-${Date.now()}`,
                    message: strings.loaderScan.alreadyConfirmed,
                    kind: "info",
                  });
                  return;
                }
                const routeRunId = routeRpc.data?.routeRunId ?? null;
                const routeTasks = tasksRpc.data ?? [];
                const loadPlan = planMobileV2RouteLoadScans({
                  tasks: routeTasks,
                  routeRunId,
                  barcodes: pendingScans.map((scan) => scan.code),
                  deviceId: registeredDeviceId,
                  activeOpsSessionId: activeRouteDepartureOpsSessionId,
                });
                if (loadPlan.kind !== "ready") {
                  emitMobileV2TraceEvent("loader.submit.blocked", {
                    action: effectiveAction,
                    reason: "missing_route_context",
                    routeRunReady: routeRunId !== null,
                    taskCount: routeTasks.length,
                    pendingCount: pendingScans.length,
                  });
                  setToast({
                    id: `route-load-context-${Date.now()}`,
                    message: strings.loaderScan.manifestRequired,
                    kind: "danger",
                  });
                  return;
                }
                const inputs = loadPlan.inputs;
                const submittedCodes = pendingScans.map((scan) => scan.code);
                void (async () => {
                  setRouteLoadScanReadbackPending(true);
                  try {
                    emitMobileV2TraceEvent("loader.submit.route_load.start", {
                      pendingCount: inputs.length,
                      routeRunReady: routeRunId !== null,
                    });
                    const readbacks = [];
                    for (const input of inputs) {
                      readbacks.push(await recordRouteLoadScanMutation.mutateAsync(input));
                    }
                    const routeReadback = await refreshMobileV2PodReadback([
                      {
                        label: "route",
                        refetch: routeRpc.refetch,
                        expect: (data) =>
                          routeRunId !== null && mobileV2RouteHasManifestReadback(data, routeRunId),
                      },
                      {
                        label: "tasks",
                        refetch: tasksRpc.refetch,
                        expect: () => true,
                      },
                    ]);
                    emitMobileV2TraceEvent("loader.submit.route_load.readback", {
                      ok: routeReadback.ok,
                      pendingCount: inputs.length,
                    });
                    if (!routeReadback.ok) {
                      setToast({
                        id: `route-load-readback-${Date.now()}`,
                        message: strings.loaderScan.refreshFailed,
                        kind: "danger",
                      });
                      return;
                    }
                    setLoaderScans(
                      readbacks.map((readback) => ({
                        id: `readback-route-load-${readback.scanEventId}`,
                        code: readback.barcode,
                        action: effectiveAction,
                        mode: loaderMode,
                        status: "ok",
                        time: clock.format(new Date()),
                      })),
                    );
                    setToast({
                      id: `route-load-submit-${Date.now()}`,
                      message: actionConfirmed(submittedCodes.length),
                      kind: "success",
                    });
                  } catch (err) {
                    if (isMobileV2WriteQueued(err)) {
                      setToast({
                        id: `route-load-queued-${Date.now()}`,
                        message: strings.delivered.waitingToSend,
                        kind: "info",
                      });
                      return;
                    }
                    setToast({
                      id: `route-load-err-${Date.now()}`,
                      message: mobileV2RouteLoadScanFailureMessage(err, strings),
                      kind: "danger",
                    });
                  } finally {
                    setRouteLoadScanReadbackPending(false);
                  }
                })();
                return;
              }
              if (submitRpc !== "induct_fieldops_parcel_v1") {
                setToast({
                  id: `loader-action-rpc-${Date.now()}`,
                  message: formatFieldOpsTemplate(strings.shell.actionUnavailable, { action: actionLabel }, ctx.locale),
                  kind: "danger",
                });
                return;
              }
              // Loader submit inducts each scanned parcel individually
              // via induct_fieldops_parcel_v1. Each call is idempotent on
              // its own correlation id; on error we stop iterating and
              // surface the first failure so the operator can resolve it
              // before resubmitting.
              //
              // E6/E11: the bay is the loader-today envelope's `bay`,
              // which the resolver returns NULL (→ "") until a loader-wave
              // source table ships. We MUST NOT write a fabricated bay
              // into the real induction record. E11 hard-gate:
              // resolveFieldopsInductionBay reads the bay STRICTLY from
              // the settled loaderTodayRpc envelope, never the screen-
              // level `liveLoaderToday` fixture fallback — so an in-flight
              // or errored query yields "" and the bay.length === 0 guard
              // below honestly blocks the write.
              // A bay the loader opened the scanner from wins over that default.
              const bay = hub.scanBay ?? resolveFieldopsInductionBay(loaderTodayRpc);
              if (bay.length === 0) {
                setToast({
                  id: `loader-bay-${Date.now()}`,
                  message: strings.loaderScan.bayRequired,
                  kind: "warning",
                });
                return;
              }
              const pendingScans = loaderScans.filter((scan) => !isMobileV2LoaderReadbackScanEntry(scan));
              if (pendingScans.length === 0) {
                setToast({
                  id: `loader-no-pending-${Date.now()}`,
                  message: strings.loaderScan.alreadyConfirmed,
                  kind: "info",
                });
                return;
              }
              const submittedCodes = pendingScans.map((scan) => scan.code);
              const submitBatch = async () => {
                for (const code of submittedCodes) {
                  await inductParcelMutation.mutateAsync({
                    p_bay: bay,
                    p_tracking_number: code,
                  });
                }
              };
              const count = pendingScans.length;
              submitBatch()
                .then(async () => {
                  const [sortationReadback] = await Promise.all([
                    sortationRpc.refetch(),
                    loaderTodayRpc.refetch(),
                  ]);
                  const readback = buildMobileV2LoaderReadbackScans({
                    recent: sortationReadback.data?.recent ?? sortationRpc.data?.recent ?? [],
                    submittedCodes,
                    action: effectiveAction,
                    mode: loaderMode,
                  });
                  if (readback.missingCodes.length > 0) {
                    setToast({
                      id: `loader-readback-missing-${Date.now()}`,
                      message: formatFieldOpsTemplate(selectFieldOpsPluralForm(strings.loaderScan, "unconfirmed", ctx.locale, readback.missingCodes.length), { count: formatMobileV2Number(readback.missingCodes.length, ctx.locale) }, ctx.locale),
                      kind: "danger",
                    });
                    return;
                  }
                  setLoaderScans([...readback.scans]);
                  setToast({
                    id: `loader-submit-${Date.now()}`,
                    message: actionConfirmed(count),
                    kind: "success",
                  });
                })
                .catch((err: unknown) => {
                  if (isMobileV2WriteQueued(err)) {
                    setToast({
                      id: `loader-queued-${Date.now()}`,
                      message: strings.delivered.waitingToSend,
                      kind: "info",
                    });
                    return;
                  }
                  setToast({
                    id: `loader-err-${Date.now()}`,
                    message: formatMobileV2UserError(err, strings.rpcErrors.loaderSubmitFailed, strings.routeReadAccess.title),
                    kind: "danger",
                  });
                });
            }}
          />
        ) : showDelivered && delivered !== null ? (
          <MobileV2DeliveredScreen
            theme={ctx.theme}
            strings={strings}
            locale={ctx.locale}
            receipt={delivered.receipt}
            next={nextStopAfterDelivery}
            onGoToNext={() => {
              if (nextStopAfterDelivery === null) return;
              setActiveStopId(nextStopAfterDelivery.id.replace(/^stop:/, ""));
              setActiveTabId("mobile-stop");
            }}
            onBackToTasks={() => setActiveTabId("mobile-tasks")}
          />
        ) : activeTabId === "mobile-pod" && (podReadbackPending || !isMobileV2StopClosedState(resolveMobileV2StopCloseoutState(liveStop.closeout, activeStopTerminalState))) ? (
          <MobileV2StopDetailStateView
            theme={ctx.theme}
            locale={ctx.locale}
            rpc={stopDetailRpc}
            strings={strings.liveReads}
            errorMessage={formatMobileV2UserError(stopDetailRpc.error, strings.liveReads.stopLoadFailed)}
            onOpenRoute={() => setActiveTabId("mobile-route")}
          >
          <MobileV2PodScreen
            theme={ctx.theme}
            locale={ctx.locale}
            policy={activePodPolicy}
            hasCod={(liveStop.cod?.amount ?? 0) > 0}
            customerName={liveStop.customerName}
            onCallCustomer={liveStop.customerPhone ? () => runIntent(() => openMobileV2Call(liveStop.customerPhone), {
              success: strings.pod.callingCustomer,
              missing: strings.pod.noCustomerPhone,
            }, {
              eventType: "mobile_route_contact",
              metadata: {
                channel: "call",
                contact_role: "customer",
                contact_source: "pod_otp",
              },
            }) : undefined}
            codAmount={liveStop.cod?.amount}
            codCurrency={livePodCurrency}
            contextKey={activeStopId}
            scanExpectedCodes={liveStop.parcels.map((parcel) => parcel.code).filter((code) => code.trim() !== "")}
            scanExpectedParcels={
              liveStop.parcels.map((parcel): MobileV2PodScanParcel => ({
                id: parcel.id,
                code: parcel.code,
              }))
            }
            initialScannedCodes={liveStop.parcels
              .filter((parcel) => parcel.status === "scanned")
              .map((parcel) => parcel.code)}
            initialArtifacts={activePodCapturedArtifacts}
            submitting={submitProofMutation.isPending || podReadbackPending}
            handoverModes={isShowcase ? MOBILE_V2_PREVIEW_HANDOVER_MODES : handoverModeRows.data}
            handoverModesLoading={!isShowcase && handoverModeRows.isLoading}
            handoverModesOffline={!online}
            onRetryHandoverModes={() => { void handoverModeRows.refetch(); }}
            // Showcase stops carry only the mapped stopType.
            stopKind={liveStop.stopKind ?? liveStop.stopType}
            contactlessSigning={contactlessSigning}
            failSheetOpen={podFailSheetOpen}
            onCloseFailSheet={() => setPodFailSheetOpen(false)}
            onExit={() => setActiveTabId("mobile-stop")}
            onCaptureArtifact={registerPodArtifact}
            onArtifactsChange={rememberActivePodArtifacts}
            onCommit={(commitContext) => {
              // Final wizard step "Commit POD" → submit_fieldops_proof_v1
              // with outcome=delivered or partial. Evidence carries every
              // captured POD method (from policy.methods) so the decision_log
              // row records the full signature/photo/OTP context.
              submitPodProof(
                commitContext.outcome,
                buildMobileV2PodCloseoutEvidence({
                  methods: commitContext.methods,
                  capturedAt: new Date().toISOString(),
                  handoverMode: commitContext.handoverMode,
                  signatureArtifactId: commitContext.signatureArtifactId,
                  artifactIds: commitContext.artifactIds,
                  scanCodes: commitContext.scanCodes,
                  deliveredBoxIds: commitContext.deliveredBoxIds,
                  deliveredBoxNumbers: commitContext.deliveredBoxNumbers,
                  otpCode: commitContext.otpCode,
                  cod: {
                    amount: liveStop.cod?.amount,
                    currency: livePodCurrency,
                    method: "cash",
                    tenderedAmount: commitContext.codTenderedAmount,
                  },
                }),
                (proofStatus) => {
                  clearActivePodArtifacts();
                  const cash = liveStop.cod?.amount ?? 0;
                  setDelivered({
                    stopTaskId: activeStopTaskId,
                    receipt: {
                      customer: liveStop.customerName,
                      time: formatFieldOpsSubmittedTime(new Date().toISOString(), ctx.locale, props.timeZone ?? null),
                      parcels: commitContext.outcome === "partial" ? commitContext.scanCodes.length : liveStop.parcels.length,
                      parcelsExpected: commitContext.outcome === "partial" ? liveStop.parcels.length : null,
                      cash: commitContext.outcome === "delivered" && cash > 0 && commitContext.methods.includes("cod")
                        ? livePodCurrency === null
                          ? formatMobileV2Amount(cash, ctx.locale)
                          : formatMobileV2CurrencyCompact(cash, livePodCurrency, { locale: ctx.locale })
                        : null,
                      proofStatus,
                    },
                  });
                },
                commitContext.methods.filter((method) =>
                  liveStop.proofChecklist.some((checkpoint) => checkpoint.key === method),
                ),
                commitContext.outcome === "partial" ? commitContext.scanCodes : undefined,
              );
            }}
            onSubmitFail={(reason, failContext) => {
              // Failed delivery POD → submit_fieldops_proof_v1 with
              // outcome=failed. Evidence carries the structured reason
              // code, policy gate state, and required operator note so
              // reviewers can replay the failed-delivery decision.
              submitPodProof(
                "failed",
                buildMobileV2PodFailureEvidence({
                  reason,
                  context: failContext,
                  capturedAt: new Date().toISOString(),
                }),
                (proofStatus) => {
                  setToast({
                    id: `fail-${reason.code}-${Date.now()}`,
                    message: proofStatus === "deferred"
                      ? strings.delivered.proofPendingSync
                      : proofStatus === "queued"
                        ? strings.pod.savedOnPhone
                        : formatFieldOpsTemplate(strings.pod.deliveryFailedReason, { reason: resolveMobileV2PodFailReasonLabel(reason, strings) }, ctx.locale),
                    kind: proofStatus === "deferred" ? "info" : reason.escalate ? "danger" : "warning",
                  });
                  setPodFailSheetOpen(false);
                  clearActivePodArtifacts();
                  setActiveTabId("mobile-stop");
                },
              );
            }}
          />
          </MobileV2StopDetailStateView>
        ) : activeTabId === "mobile-stop" || activeTabId === "mobile-pod" ? (
          <MobileV2StopDetailStateView
            theme={ctx.theme}
            locale={ctx.locale}
            rpc={stopDetailRpc}
            strings={strings.liveReads}
            errorMessage={formatMobileV2UserError(stopDetailRpc.error, strings.liveReads.stopLoadFailed)}
            onOpenRoute={() => setActiveTabId("mobile-route")}
          >
          <MobileV2StopScreen
            theme={ctx.theme}
            locale={ctx.locale}
            timeZone={props.timeZone}
            failReasons={podPolicy.failReasons}
            damageSeverities={damageHoldPolicy.severities}
            stop={liveStop}
            locationReadback={activeStopLocationReadback}
            terminalState={activeStopTerminalState}
            intentReadback={routeIntentReadback}
            onCall={() =>
              // B1 fix: real device dialer intent (`tel:`).
              runIntent(() => openMobileV2Call(liveStop.customerPhone), {
                success: formatFieldOpsTemplate(strings.shell.calling, { name: liveStop.customerName }, ctx.locale),
                missing: strings.stop.noPhone,
              }, {
                eventType: "mobile_route_contact",
                metadata: {
                  channel: "call",
                  contact_role: "customer",
                  contact_source: "stop_detail",
                },
              })
            }
            onWhatsApp={() =>
              // B1 fix: real WhatsApp intent (`https://wa.me/...`).
              runIntent(() => openMobileV2WhatsApp(liveStop.customerPhone), {
                success: strings.shell.whatsAppOpened,
                missing: strings.stop.noPhone,
              }, {
                eventType: "mobile_route_contact",
                metadata: {
                  channel: "whatsapp",
                  contact_role: "customer",
                  contact_source: "stop_detail",
                },
              })
            }
            onNavigate={() =>
              // B1 fix: real maps navigation intent to the stop address.
              runIntent(
                () =>
                  openMobileV2Maps(
                    composeMobileV2AddressText({
                      addressLines: liveStop.addressLines,
                      addressNote: null,
                    }),
                  ),
                {
                  success: strings.shell.openingNavigation,
                  missing: strings.stop.noAddress,
                },
                {
                  eventType: "mobile_route_navigate",
                  metadata: {
                    provider: "device_default",
                  },
                },
              )
            }
            onCopyAddress={() =>
              // B1 fix: real clipboard write (web) / share sheet (native).
              runIntent(
                () =>
                  copyMobileV2Text(
                    composeMobileV2AddressText({
                      addressLines: liveStop.addressLines,
                      addressNote: liveStop.addressNote,
                      trackingCode: liveStop.trackingCode,
                    }),
                  ),
                { success: strings.stop.addressCopied, missing: strings.stop.noAddress },
              )
            }
            onShareAddress={() =>
              // B1 fix: real OS share sheet.
              runIntent(
                () =>
                  shareMobileV2Text(
                    composeMobileV2AddressText({
                      addressLines: liveStop.addressLines,
                      addressNote: liveStop.addressNote,
                      trackingCode: liveStop.trackingCode,
                    }),
                    formatFieldOpsTemplate(strings.stop.stopSeq, { seq: liveStop.trackingCode }, ctx.locale),
                  ),
                { success: strings.stop.shareOpened, missing: strings.stop.noAddress },
              )
            }
            // #983: proof capture is the fallback only after the policy is known
            scanPolicyNotice={scanPolicyNotice}
            onScanParcel={stopScanTarget === "unavailable" ? undefined : () => {
              if (stopScanTarget === "scan_sheet") {
                setPodFailSheetOpen(false);
                setStopScanStatus(null);
                setStopScanSheetOpen(true);
                return;
              }
              setPodFailSheetOpen(false);
              setActiveTabId("mobile-pod");
            }}
            selectedParcelId={resolveMobileV2SelectedStopParcelId(activeStopId, stopParcelSelection)}
            onParcelPress={(parcelId) => {
              if (
                isMobileV2StopClosedState(resolveMobileV2StopCloseoutState(liveStop.closeout, activeStopTerminalState)) &&
                !resolveMobileV2StopAllowedActions(liveStop.closeout, activeStopTerminalState).has("flag_damage_hold")
              ) {
                return;
              }
              setStopParcelSelection({ stopId: activeStopId, parcelId });
            }}
            onDamageHold={openDamageHoldForActiveStop}
            onReschedule={openRescheduleForActiveStop}
            onReassign={reassignCandidates.length === 0 ? undefined : () => setReassignOpen(true)}
            onReportIncident={() => openIncidentSheet(activeStopId)}
            stopIncidentHistory={stopIncidentController.historyState}
            onRefreshStopIncidents={() => { void stopIncidentController.refetchHistory(); }}
            onMarkReturnReceived={markReturnReceivedForActiveStop}
            unavailableActions={
              returningStopId === activeStopId
                ? { mark_return_received: strings.stop.markingReturnReceived }
                : undefined
            }
            onProofPress={() => {
              setPodFailSheetOpen(false);
              setActiveTabId("mobile-pod");
            }}
            onPodSubmit={() => {
              if (isMobileV2StopClosedState(resolveMobileV2StopCloseoutState(liveStop.closeout, activeStopTerminalState))) return;
              setPodFailSheetOpen(false);
              setActiveTabId("mobile-pod");
            }}
            onFail={() => {
              if (isMobileV2StopClosedState(resolveMobileV2StopCloseoutState(liveStop.closeout, activeStopTerminalState))) return;
              setPodFailSheetOpen(true);
              setActiveTabId("mobile-pod");
            }}
          />
          </MobileV2StopDetailStateView>
        ) : activeTabId === "mobile-route" ? (
          // B1 fix: the Route tab previously matched no branch and fell
          // through to the showcase debug panel. The real Route screen
          // renders here; its stop list is resolver-driven via
          // useFieldopsRouteRpc (resolve_fieldops_tasks_v1 driver role)
          // with MOBILE_V2_PREVIEW_ROUTE as the preview/offline fallback.
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(routeRpc)}
            isError={routeRpc.isError}
            errorMessage={formatMobileV2UserError(routeRpc.error, strings.rpcErrors.route, strings.routeReadAccess.title)}
            onRetry={() => { void routeRpc.refetch(); }}
          >
            <MobileV2RouteScreen
              theme={ctx.theme}
              locale={ctx.locale}
              // F8: the saved-view list + active view are the real
              // design SSOT route views (app-store.jsx DEFAULT_VIEWS).
              activeView={
                {
                  id: routeActiveView.id,
                  name: routeActiveView.name,
                  emoji: routeActiveView.emoji,
                  builtin: routeActiveView.builtin,
                } as MobileV2RouteSavedView
              }
              views={routeSavedViews.views}
              // F9: rows are the LIVE filtered + sorted route stop list.
              rows={routeViewResult.rows}
              // U1 fix: when the active view's group key is not "none",
              // pass the pre-computed group sections so the screen
              // renders per-group headers (was a flat list regardless).
              groups={
                routeViewResult.groups.length > 0
                  ? routeViewResult.groups
                  : undefined
              }
              totalStops={routeTotalStops}
              searchValue={routeSearch}
              density={routeDensity}
              sortLabel={getMobileV2RouteSortLabel(routeSortKey, strings)}
              groupLabel={getMobileV2RouteGroupLabel(routeGroupKey, strings)}
              filterCount={routeFilterCount}
              dirty={mobileV2RouteViewDiffers(routeActiveView, routeViewSettings)}
              manifestSummary={routeManifestSummary}
              onConfirmDeparture={handleConfirmRouteDeparture}
              isConfirmingDeparture={confirmRouteDepartureMutation.isPending || routeDepartureReadbackPending}
              onSearchChange={setRouteSearch}
              // F8/F9: the chips open real sheets.
              onOpenViews={() => setRouteSheet("views")}
              onOpenFilters={() => setRouteSheet("filters")}
              onOpenGroup={() => setRouteSheet("group")}
              onOpenSort={() => setRouteSheet("sort")}
              onToggleDensity={toggleRouteDensity}
              onSaveView={() => setRouteViewName("")}
              onOpenMap={() => setActiveTabId("mobile-map")}
              onOpenScan={() => setActiveTabId("mobile-scan")}
              onSelectStop={(id) => {
                // Route stop ids carry the `stop:<route_stops UUID>`
                // prefix (resolve_fieldops_tasks_v1 task_id). Strip it so
                // the stop-detail RPC targets the persisted row, mirroring
                // the Tasks screen's onTaskPress.
                const stopId = id.startsWith("stop:") ? id.slice("stop:".length) : id;
                setActiveStopId(stopId);
                setActiveTabId("mobile-stop");
              }}
              onClearFilters={() => {
                setRouteSearch("");
                setRouteStatusFilter([]);
                setRouteCodOnly(false);
                setRouteFragileOnly(false);
                setRouteReattemptOnly(false);
                setToast({ id: `clear-${Date.now()}`, message: strings.taskViews.filtersCleared, kind: "info" });
              }}
            />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-map" ? (
          // E2 fix: the Live-route map screen derives its data from the
          // resolver-driven route stops (projectMobileV2RouteMap over
          // useFieldopsRouteRpc) — NOT the PREVIEW/DEV route fixture.
          // `upcoming` / `active` / `pendingCount` / `routeId` come from
          // the resolved route; per-stop ETA/distance + route alerts are
          // 0 / empty (no live optimizer/traffic resolver yet) — honest
          // "not computed" values, never fabricated estimates.
          <MobileV2ListStateView
            theme={ctx.theme}
            locale={ctx.locale}
            isLoading={isMobileV2ListLoading(routeRpc)}
            isError={routeRpc.isError}
            errorMessage={formatMobileV2UserError(routeRpc.error, strings.rpcErrors.route, strings.routeReadAccess.title)}
            onRetry={() => { void routeRpc.refetch(); }}
          >
          <MobileV2MapScreen
            theme={ctx.theme}
            routeId={routeMapView.routeId}
            pendingCount={routeMapView.pendingCount}
            distanceLeftKm={routeMapView.distanceLeftKm}
            alerts={routeMapView.alerts}
            mapStops={routeMapView.mapStops}
            upcoming={routeMapView.upcoming}
            active={routeMapView.active}
            mapPolicy={mapPolicy}
            locationReadback={mapLocationReadback}
            locale={ctx.locale}
            onRecordLocation={handleRecordMapLocation}
            onSelectStop={(id) => {
              const stopId = id.startsWith("stop:") ? id.slice("stop:".length) : id;
              setActiveStopId(stopId);
              setActiveTabId("mobile-stop");
            }}
            onNavigateActive={routeMapView.active === null ? undefined : () => {
              const address = routeMapView.active?.address ?? "";
              return runIntent(
                () => openMobileV2Maps(address),
                { success: strings.shell.openingNavigation, missing: strings.stop.noAddress },
                { eventType: "mobile_route_navigate", metadata: { provider: "device_default" } },
              );
            }}
            onOpenActive={() => {
              const activeId = routeMapView.active?.id;
              if (activeId === undefined) return;
              setActiveStopId(
                activeId.startsWith("stop:") ? activeId.slice("stop:".length) : activeId,
              );
              setActiveTabId("mobile-stop");
            }}
          />
          </MobileV2ListStateView>
        ) : activeTabId === "mobile-tasks" ? (
          <MobileV2TasksScreen
            theme={ctx.theme}
            locale={ctx.locale}
            timeZone={props.timeZone}
            state={tasksRpcState}
            query={tasksQuery}
            onQueryChange={setTasksQuery}
            // F7: the List / Board / Map segmented control is now live —
            // each cell renders a real view body.
            viewMode={tasksViewMode}
            onViewModeChange={setTasksViewMode}
            // F7/F8/F9: the host owns the saved-view filter + sort + group
            // so the body renders the host-computed groups directly.
            precomputedGroups={tasksViewResult.groups}
            precomputedTasks={tasksViewResult.rows}
            filterLabel={
              tasksFilterCount > 0 ? strings.route.filtersCount.replace("{count}", () => formatMobileV2Number(tasksFilterCount, ctx.locale)) : strings.tasksScreen.filters
            }
            filterActive={tasksFilterCount > 0}
            groupLabel={getMobileV2TaskGroupLabel(tasksGroupKey, strings)}
            sortLabel={getMobileV2TaskSortLabel(tasksSortKey, strings)}
            onTaskPress={(task) => {
              if (task.type === "pickup" || task.action === "pickup" || task.task_id.startsWith("pickup:")) {
                const routeStopId = task.task_id.startsWith("pickup:")
                  ? task.task_id.slice("pickup:".length)
                  : typeof task.meta.route_stop_id === "string"
                    ? task.meta.route_stop_id
                    : null;
                const shipmentId = typeof task.meta.shipment_id === "string" ? task.meta.shipment_id : null;
                const match = livePickups.find((pickup) => (
                  pickup.id === routeStopId
                  || pickup.routeStopId === routeStopId
                  || pickup.shipmentId === shipmentId
                  || (task.code !== null && pickup.wb === task.code)
                ));
                if (match !== undefined) {
                  setActivePickupId(match.id);
                  setActiveTabId("mobile-pickup-detail");
                  setToast({
                    id: `open-pickup-${Date.now()}`,
                    message: formatFieldOpsTemplate(strings.pickupDetail.opening, { item: match.wb }, ctx.locale),
                    kind: "info",
                  });
                  return;
                }
                // Not in the list yet: open its own screen and read again.
                setActivePickupId(routeStopId ?? shipmentId ?? task.task_id);
                setActiveTabId("mobile-pickup-detail");
                void pickupsRpc.refetch();
                return;
              }
              if (task.task_id.startsWith("stop:")) {
                // task_id is `stop:<route_stops UUID>` — feed the real
                // row id to the stop-detail RPC + POD write so the
                // native shell targets the persisted stop (the showcase
                // task fixture id short-circuits to the fallback).
                const stopId = task.task_id.slice("stop:".length);
                const shipmentId = typeof task.meta.shipment_id === "string" ? task.meta.shipment_id : null;
                const shipmentStatus =
                  typeof task.meta.shipment_status === "string" ? task.meta.shipment_status : "";
                const pickupIntent =
                  task.type === "pickup"
                  || task.action === "pickup"
                  || shipmentStatus.startsWith("pickup_");
                const pickupMatch = livePickups.find((pickup) => (
                  pickup.id === stopId
                  || pickup.routeStopId === stopId
                  || pickup.shipmentId === shipmentId
                  || (task.code !== null && pickup.wb === task.code)
                ));
                if (pickupMatch !== undefined) {
                  setActivePickupId(pickupMatch.id);
                  setActiveTabId("mobile-pickup-detail");
                  setToast({
                    id: `open-pickup-stop-${Date.now()}`,
                    message: formatFieldOpsTemplate(strings.pickupDetail.opening, { item: pickupMatch.wb }, ctx.locale),
                    kind: "info",
                  });
                  return;
                }
                if (pickupIntent) {
                  setActivePickupId(stopId);
                  setActiveTabId("mobile-pickup-detail");
                  setToast({
                    id: `open-pickup-stop-${Date.now()}`,
                    message: formatFieldOpsTemplate(strings.pickupDetail.opening, { item: task.code ?? task.title }, ctx.locale),
                    kind: "info",
                  });
                  return;
                }
                setActiveStopId(stopId);
                setActiveTabId("mobile-stop");
                setToast({
                  id: `open-stop-${Date.now()}`,
                  message: formatFieldOpsTemplate(strings.shell.opening, { item: task.code ?? task.title }, ctx.locale),
                  kind: "info",
                });
                return;
              }
              setToast({
                id: `task-${task.task_id}-${Date.now()}`,
                message: formatFieldOpsTemplate(strings.shell.opened, { item: task.code ?? task.title }, ctx.locale),
                kind: "info",
              });
            }}
            onScanPress={() => {
              // B1 fix: open the REAL scan screen instead of a no-op
              // "Scanner opened" toast.
              setActiveTabId("mobile-scan");
            }}
            // F9: Filters / Group / Sort chips open real sheets.
            onFilterPress={() => setTasksSheet("filters")}
            onSortPress={() => setTasksSheet("sort")}
            onGroupPress={() => setTasksSheet("group")}
            // U6: empty-state Clear-filters action — resets the search
            // query + filter selection (mirrors the design ScrTasks
            // empty-state Clear-filters button).
            onClearFilters={() => {
              setTasksQuery("");
              setTasksFilters({});
              setToast({ id: `tclear-${Date.now()}`, message: strings.taskViews.filtersCleared, kind: "info" });
            }}
          />
        ) : (
          // F1 fix: every registered role/tab id now resolves to a real
          // screen above. This branch is only reachable if an
          // UNREGISTERED tab id is selected — it surfaces an honest
          // "screen not available" state (no fabricated KPIs / dead
          // buttons) and routes the user back to Tasks. The former
          // theme/role/icons debug sandbox lived here.
          <ScrollView contentContainerStyle={{ padding: 16 }}>
            <FxCard theme={ctx.theme} soft>
              <FxCol gap={12}>
                <FxRow gap={10} align="center">
                  <FxIcon name="alert" size={20} color={ctx.theme.warning} />
                  <Text
                    style={{
                      ...aligned,
                      color: ctx.theme.ink,
                      fontSize: 14,
                      fontWeight: "600",
                    }}
                  >
                    {strings.shell.unavailableScreen}
                  </Text>
                </FxRow>
                <Text style={{ ...aligned, color: ctx.theme.muted, fontSize: 12 }}>
                  {strings.shell.missingRoute}
                </Text>
                <FxButton
                  theme={ctx.theme}
                  variant="soft"
                  size="sm"
                  icon="list"
                  onPress={() => setActiveTabId("mobile-tasks")}
                >
                  {strings.shell.backToTasks}
                </FxButton>
              </FxCol>
            </FxCard>
          </ScrollView>
        )}

        {/* F11 fix: removed the Tasks sticky-footer "Continue route" CTA
            (it had no onPress and a hardcoded "3 stops · ETA 14:22"
            subtitle). The design ScrTasks default screen has no sticky
            footer — its only fixed bar is the bulk-select action bar. */}
      </ScreenShell>

      <AppDrawer
        theme={ctx.theme}
        visible={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        identity={resolveMobileV2DrawerIdentity(profile.name, profile.badge, profileIdentityState)}
        availableRoles={availableRoles}
        activeRole={activeRole}
        onSelectRole={(role) => {
          handleActiveRoleChange(role);
          setDrawerOpen(false);
        }}
        allSections={resolvedNav}
        capabilities={visibleCapabilities}
        onSelectItem={(item) => {
          setDrawerOpen(false);
          selectTab(item);
        }}
        onSignOut={() => {
          setDrawerOpen(false);
          handleSignOut();
        }}
      />

      {comms.sheets}

      {/* B1 fix: the real incident report sheet, hosted at PreviewBody
          level so any screen's "Report incident" action opens it. The
          type registry is resolved via mobile_incident_policy
          (incidentTypes); onSubmit persists through
          submit_fieldops_incident_v1 — no toast-only stub. */}
      <MobileV2IncidentSheet
        theme={ctx.theme}
        locale={ctx.locale}
        timeZone={props.timeZone}
        visible={incidentSheetOpen}
        onClose={() => {
          setIncidentSheetOpen(false);
          setIncidentReadbackError(null);
          setIncidentVerifiedReadback(null);
          setIncidentCaptureError(null);
        }}
        onCall={(phone) =>
          runIntent(() => openMobileV2Call(phone), {
            success: formatFieldOpsTemplate(strings.shell.calling, { name: phone }, ctx.locale),
          })
        }
        types={activeIncidentTypes}
        typesState={resolveMobileV2IncidentTypesState(
          isStopIncidentSheet
            ? {
                isLoading: stopIncidentController.stopTypesQuery.isLoading,
                isError: stopIncidentController.stopTypesQuery.isError,
                count: stopIncidentController.stopTypesQuery.data?.length,
                errorMessage: formatMobileV2UserError(
                  stopIncidentController.stopTypesQuery.error,
                  strings.liveReads.incidentTypesLoadFailed,
                ),
                emptyMessage: strings.liveReads.incidentTypesEmpty,
                retryLabel: strings.liveReads.retry,
                onRetry: () => { void stopIncidentController.stopTypesQuery.refetch(); },
              }
            : {
                isLoading: isMobileV2ListLoading(incidentTypesRpc),
                isError: incidentTypesRpc.isError,
                count: incidentTypesRpc.data?.length,
                errorMessage: formatMobileV2UserError(
                  incidentTypesRpc.error,
                  strings.liveReads.incidentTypesLoadFailed,
                ),
                emptyMessage: strings.liveReads.incidentTypesEmpty,
                retryLabel: strings.liveReads.retry,
                onRetry: () => { void incidentTypesRpc.refetch(); },
              },
        )}
        selectedTypeId={incidentTypeId}
        photoCaptured={incidentPhoto || incidentEvidenceArtifacts.length > 0}
        photoCaptureElement={
          !isShowcase ? (
            <MobileV2IncidentCameraCapture
              theme={ctx.theme}
              copy={strings.incident}
              direction={ctx.direction}
              photoCaptured={incidentPhoto || incidentEvidenceArtifacts.length > 0}
              canAddMore={incidentEvidenceArtifacts.length < MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS}
              busy={submitIncidentMutation.isPending || incidentReadbackPending || incidentCaptureBusy}
              captureError={incidentCaptureError}
              onCapture={handleIncidentPhotoCapture}
            />
          ) : undefined
        }
        captureBusy={incidentCaptureBusy}
        captureError={incidentCaptureError}
        evidenceArtifacts={incidentEvidenceArtifacts}
        maxEvidenceItems={MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS}
        onRemoveEvidence={handleRemoveIncidentEvidence}
        stopTrackingCode={isStopIncidentSheet ? liveStop.trackingCode : null}
        stopIncidentHistory={isStopIncidentSheet ? stopIncidentController.historyState : null}
        onRefreshStopIncidents={
          isStopIncidentSheet ? () => { void stopIncidentController.refetchHistory(); } : undefined
        }
        statement={incidentStatement}
        submitting={submitIncidentMutation.isPending || incidentReadbackPending}
        latestIncident={visibleLatestIncident}
        readbackError={incidentReadbackError}
        onSelectType={setIncidentTypeId}
        onTogglePhoto={handleIncidentPhotoCapture}
        onStatementChange={setIncidentStatement}
        onSubmit={() => {
          const picked = activeIncidentTypes.find((t) => t.id === incidentTypeId);
          if (picked === undefined) return;
          setIncidentReadbackError(null);
          setIncidentVerifiedReadback(null);
          setIncidentCaptureError(null);
          setIncidentReadbackPending(true);
          void (async () => {
            try {
              if (isStopIncidentSheet && incidentStopId !== null) {
                const scope = stopIncidentController.scope;
                const sourceTask = stopIncidentController.sourceTask;
                if (
                  mobileRpc.supabase === null ||
                  incidentCacheStore === null ||
                  scope === null ||
                  sourceTask === null ||
                  !sourceTask.actionable
                ) {
                  setIncidentReadbackError(strings.incident.stopUnavailable);
                  return;
                }
                if (incidentEvidenceArtifacts.length === 0) {
                  setIncidentReadbackError(strings.incident.photoRequired);
                  return;
                }
                const outcome = await submitMobileV2RouteStopIncident({
                  supabase: mobileRpc.supabase,
                  cacheStore: incidentCacheStore,
                  outbox: mobileRpc.outbox,
                  attestRpc: mobileRpc.attestRpc,
                  online,
                  scope,
                  sourceTaskId: sourceTask.id,
                  routeStopId: incidentStopId,
                  incidentType: picked.id,
                  summary: incidentStatement.trim(),
                  artifactIds: incidentEvidenceArtifacts.map((item) => item.artifactId),
                  readScope: stopIncidentController.readScope,
                });
                const history = await stopIncidentController.refetchHistory();
                const confirmed =
                  outcome.status === "accepted" &&
                  Array.isArray(history) &&
                  history.some(
                    (item) =>
                      item.queueId === outcome.queueId &&
                      item.state === "verified" &&
                      item.proof !== null,
                  );
                setToast({
                  id: `inc-stop-${Date.now()}`,
                  message: confirmed
                    ? strings.incident.stopConfirmedToast
                    : strings.incident.stopQueuedPendingToast,
                  kind: confirmed ? "success" : "warning",
                });
                setIncidentTypeId(null);
                setIncidentPhoto(false);
                setIncidentEvidenceArtifacts([]);
                setIncidentStatement("");
                return;
              }
              const photoPath = incidentEvidenceArtifacts[0]?.storageKey ?? null;
              const write = await submitIncidentMutation.mutateAsync({
                p_type_id: picked.id,
                p_stop_id: isMobileV2PersistedUuid(incidentStopId) ? incidentStopId : null,
                p_severity: picked.severity,
                p_statement: incidentStatement.trim(),
                p_photo_path: photoPath,
              });
              const readback = await latestIncidentRpc.refetch();
              const matchedReadback = readback.data ?? null;
              if (
                !isShowcase &&
                !mobileV2IncidentMatchesWrite(
                  matchedReadback,
                  write,
                  picked.id,
                  picked.severity,
                  incidentStatement,
                  photoPath,
                )
              ) {
                const message = strings.incident.readbackMismatch;
                setIncidentVerifiedReadback(null);
                setIncidentReadbackError(message);
                setToast({
                  id: `inc-readback-err-${Date.now()}`,
                  message,
                  kind: "danger",
                });
                return;
              }
              setToast({
                id: `inc-${Date.now()}`,
                message:
                  picked.severity === "high"
                    ? strings.incident.filedHighToast
                    : strings.incident.filedToast,
                kind: picked.severity === "high" ? "danger" : "success",
              });
              setIncidentVerifiedReadback(isShowcase ? null : matchedReadback);
              setIncidentTypeId(null);
              setIncidentPhoto(false);
              setIncidentEvidenceArtifacts([]);
              setIncidentStatement("");
              setIncidentStopId(null);
            } catch (err) {
              if (isMobileV2WriteQueued(err)) {
                setIncidentVerifiedReadback(null);
                setIncidentReadbackError(null);
                setToast({
                  id: `inc-queued-${Date.now()}`,
                  message: strings.delivered.waitingToSend,
                  kind: "info",
                });
                setIncidentTypeId(null);
                setIncidentPhoto(false);
                setIncidentEvidenceArtifacts([]);
                setIncidentStatement("");
                setIncidentStopId(null);
                return;
              }
              const message = formatMobileV2UserError(err, strings.incident.submitFailed, strings.routeReadAccess.title);
              setIncidentVerifiedReadback(null);
              setIncidentReadbackError(message);
              setToast({
                id: `inc-err-${Date.now()}`,
                message,
                kind: "danger",
              });
            } finally {
              setIncidentReadbackPending(false);
            }
          })();
        }}
      />

      {/* F8/F9 — Tasks saved-view picker + filter / group / sort sheets.
          The app-bar title and the Filters/Group/Sort chips open these;
          a pick applies the view / selection so the list actually
          re-filters / re-sorts / re-groups. */}
      <MobileV2RescheduleSheet
        theme={ctx.theme}
        locale={ctx.locale}
        visible={rescheduleSheetOpen}
        onClose={() => {
          setRescheduleSheetOpen(false);
          setRescheduleReadbackError(null);
          setRescheduleVerifiedReadback(null);
        }}
        stopRef={liveStop.trackingCode}
        currentWindow={liveStop.window}
        suggestedWindows={rescheduleWindows}
        selectedWindowId={rescheduleWindowId}
        noteText={rescheduleNote}
        submitting={submitRescheduleMutation.isPending || rescheduleReadbackPending}
        latestReschedule={rescheduleVerifiedReadback}
        readbackError={rescheduleReadbackError}
        onSelectWindow={setRescheduleWindowId}
        onNoteChange={setRescheduleNote}
        onConfirm={handleSubmitReschedule}
      />

      <MobileV2StopParcelScanSheet
        // #678/#1892: reset target state via sessionKey so opening a pickup scan does not remount MobileV2BottomSheet.
        sessionKey={stopScanPickup === null ? "stop" : `pickup:${stopScanPickup.id}:${stopScanPickup.mode ?? "device"}`}
        theme={ctx.theme}
        locale={ctx.locale}
        visible={stopScanSheetOpen}
        title={stopScanPickup === null ? undefined : strings.detail.scanParcel}
        initialMode={stopScanPickup?.mode}
        platform={stopScanPlatform}
        modes={stopScanModes}
        busy={stopScanBusy}
        status={stopScanStatus}
        reasons={stopScanReasons}
        reasonsState={stopScanReasonRows.isError ? "error" : stopScanReasonRows.data === undefined ? "loading" : "ready"}
        onRetryReasons={() => { void stopScanReasonRows.refetch(); }}
        onBarcode={(barcode, mode, reasonCode) => { void handleStopParcelBarcode(barcode, mode, reasonCode); }}
        onClose={() => {
          setStopScanSheetOpen(false);
          setStopScanPickup(null);
        }}
      />

      <MobileV2DamageHoldSheet
        theme={ctx.theme}
        locale={ctx.locale}
        timeZone={props.timeZone}
        visible={damageHoldSheetOpen}
        onClose={() => {
          setDamageHoldSheetOpen(false);
          setDamageHoldReadbackError(null);
          setDamageHoldVerifiedReadback(null);
        }}
        parcelId={damageHoldParcelLabel ?? damageHoldParcelId ?? strings.riderToday.kind.parcel}
        severities={damageHoldPolicy.severities}
        selectedSeverityId={damageHoldSeverityId}
        note={damageHoldNote}
        photoCaptured={damageHoldPhotoArtifact !== null}
        onSelectSeverity={setDamageHoldSeverityId}
        onNoteChange={setDamageHoldNote}
        onTogglePhoto={(capture) => { void handleDamageHoldPhotoCapture(capture); }}
        onConfirm={handleSubmitDamageHold}
        submitting={submitDamageHoldMutation.isPending || damageHoldReadbackPending}
        requireCameraCapture={!isShowcase}
        captureBusy={damageHoldCaptureBusy}
        captureError={damageHoldReadbackError}
        latestDamageHold={damageHoldVerifiedReadback}
        readbackError={damageHoldReadbackError}
      />

      <MobileV2SavedViewsSheet
        theme={ctx.theme}
        visible={tasksSheet === "views"}
        onClose={() => setTasksSheet(null)}
        views={MOBILE_V2_TASK_DEFAULT_VIEWS.map((v) => ({
          id: v.id,
          name: getMobileV2TaskViewName(v.id, v.name, strings),
          emoji: v.emoji,
          builtin: v.builtin,
          count: tasksRpcState.kind === "ready"
            ? formatMobileV2Number(applyMobileV2TaskFilters(tasksRpcState.tasks, v.filters).length, ctx.locale)
            : undefined,
          summary: strings.savedViewsSheet.viewSummary
            .replace("{group}", () => getMobileV2GroupHint(v.group, getMobileV2TaskGroupLabel(v.group, strings), strings))
            .replace("{sort}", () => getMobileV2TaskSortHint(v.sort, strings)),
        }))}
        activeId={tasksActiveViewId}
        onPick={(id) => {
          const view = MOBILE_V2_TASK_DEFAULT_VIEWS.find((v) => v.id === id);
          if (view !== undefined) {
            setTasksActiveViewId(view.id);
            setTasksFilters(view.filters);
            setTasksSortKey(view.sort);
            setTasksGroupKey(view.group);
          }
          setTasksSheet(null);
        }}
      />
      <MobileV2TaskFiltersSheet
        theme={ctx.theme}
        visible={tasksSheet === "filters"}
        onClose={() => setTasksSheet(null)}
        fields={MOBILE_V2_TASK_FILTER_FIELDS.map((f) => ({
          key: f.key,
          label: getMobileV2TaskFilterFieldLabel(f.key, strings),
          kind: f.kind,
          options:
            f.dynamic === true
              ? tasksAreaOptions.map((a) => ({ value: a, label: isolateFieldOpsValue(a, ctx.locale) }))
              : f.options?.map((o) => ({ value: o.value, label: getMobileV2TaskFilterOptionLabel(o.value, strings) })),
        }))}
        filters={tasksFilters}
        activeCount={tasksFilterCount}
        resultLabel={formatMobileV2ListCount("taskCount", tasksViewResult.rows.length, strings, ctx.locale)}
        onChange={setTasksFilters}
        onApply={() => setTasksSheet(null)}
      />
      <MobileV2PickerSheet
        theme={ctx.theme}
        visible={tasksSheet === "group"}
        onClose={() => setTasksSheet(null)}
        title={strings.route.groupBy}
        options={MOBILE_V2_TASK_GROUP_OPTIONS.map((o) => ({ key: o.key, label: getMobileV2TaskGroupLabel(o.key, strings) }))}
        value={tasksGroupKey}
        onPick={(key) => {
          setTasksGroupKey(key as MobileV2TaskGroupKey);
          setTasksSheet(null);
        }}
      />
      <MobileV2PickerSheet
        theme={ctx.theme}
        visible={tasksSheet === "sort"}
        onClose={() => setTasksSheet(null)}
        title={strings.route.sortBy}
        options={MOBILE_V2_TASK_SORT_OPTIONS.map((o) => ({ key: o.key, label: getMobileV2TaskSortLabel(o.key, strings) }))}
        value={tasksSortKey}
        onPick={(key) => {
          setTasksSortKey(key as MobileV2TaskSortKey);
          setTasksSheet(null);
        }}
      />

      {/* F8/F9 — Route saved-view picker + filter / group / sort sheets. */}
      <MobileV2SavedViewsSheet
        theme={ctx.theme}
        visible={routeSheet === "views"}
        onClose={() => setRouteSheet(null)}
        views={routeSavedViews.views.map((v) => ({
          id: v.id,
          name: getMobileV2RouteViewName(v.id, v.name, strings),
          emoji: v.emoji,
          builtin: v.builtin,
          summary: strings.savedViewsSheet.viewSummary
            .replace("{group}", () => getMobileV2GroupHint(v.group, getMobileV2RouteGroupLabel(v.group, strings), strings))
            .replace("{sort}", () => getMobileV2RouteSortLabel(v.sort, strings).toLowerCase()),
        }))}
        activeId={routeActiveViewId}
        canDelete={(id) => isMobileV2CustomRouteView({ id })}
        onDelete={(id) => {
          void routeSavedViews.remove(id).then(
            () => {
              if (id === routeActiveViewId) applyRouteView(routeSavedViews.views[0]!);
              setToast({ id: `view-deleted-${Date.now()}`, message: strings.route.viewDeleted, kind: "success" });
            },
            () => setToast({ id: `view-delete-failed-${Date.now()}`, message: strings.route.viewSaveFailed, kind: "danger" }),
          );
        }}
        onPick={(id) => {
          const view = routeSavedViews.views.find((v) => v.id === id);
          if (view !== undefined) applyRouteView(view);
          setRouteSheet(null);
        }}
      />
      <MobileV2TaskFiltersSheet
        theme={ctx.theme}
        visible={routeSheet === "filters"}
        onClose={() => setRouteSheet(null)}
        fields={[
          {
            key: "status",
            label: strings.taskViews.routeGroupStatus,
            kind: "enum",
            options: [
              { value: "pending", label: strings.taskViews.statusPending },
              { value: "current", label: strings.taskViews.statusCurrent },
              { value: "done", label: strings.taskViews.statusDone },
              { value: "sla", label: strings.taskViews.statusSla },
              { value: "failed", label: strings.taskViews.statusFailed },
            ],
          },
          { key: "cod", label: strings.taskViews.hasCod, kind: "bool" },
          // U4: Fragile + Re-attempt — the route stop row type carries
          // `fragile` / `attempts`, so these filters are portable.
          { key: "fragile", label: strings.route.fragile, kind: "bool" },
          { key: "reattempt", label: strings.taskViews.reattempt, kind: "bool" },
        ]}
        filters={{
          status: routeStatusFilter,
          cod: routeCodOnly ? true : undefined,
          fragile: routeFragileOnly ? true : undefined,
          reattempt: routeReattemptOnly ? true : undefined,
        }}
        activeCount={routeFilterCount}
        resultLabel={formatMobileV2ListCount("stopCount", routeViewResult.rows.length, strings, ctx.locale)}
        onChange={(next) => {
          const status = next.status;
          setRouteStatusFilter(Array.isArray(status) ? status : []);
          setRouteCodOnly(next.cod === true);
          setRouteFragileOnly(next.fragile === true);
          setRouteReattemptOnly(next.reattempt === true);
        }}
        onApply={() => setRouteSheet(null)}
      />
      <MobileV2PickerSheet
        theme={ctx.theme}
        visible={routeSheet === "group"}
        onClose={() => setRouteSheet(null)}
        title={strings.route.groupBy}
        options={MOBILE_V2_ROUTE_GROUP_OPTIONS.map((o) => ({ key: o.key, label: getMobileV2RouteGroupLabel(o.key, strings) }))}
        value={routeGroupKey}
        onPick={(key) => {
          setRouteGroupKey(key as MobileV2RouteGroupKey);
          setRouteSheet(null);
        }}
      />
      <MobileV2PickerSheet
        theme={ctx.theme}
        visible={routeSheet === "sort"}
        onClose={() => setRouteSheet(null)}
        title={strings.route.sortBy}
        options={MOBILE_V2_ROUTE_SORT_OPTIONS.map((o) => ({ key: o.key, label: getMobileV2RouteSortLabel(o.key, strings) }))}
        value={routeSortKey}
        onPick={(key) => {
          setRouteSortKey(key as MobileV2RouteSortKey);
          setRouteSheet(null);
        }}
      />

      <MobileV2PickerSheet
        theme={ctx.theme}
        visible={pickupFailureReasonSheet !== null}
        onClose={() => setPickupFailureReasonSheet(null)}
        title={strings.composer.pickupFailureReason}
        options={pickupFailureReasons}
        value={pickupFailureReason}
        onPick={(key) => {
          setPickupFailureReason(key);
          setPickupFailureNoteSheet(pickupFailureReasonSheet);
          setPickupFailureReasonSheet(null);
        }}
      />
      {pickupHandoffSheet !== null ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            backgroundColor: "rgba(0,0,0,0.35)",
            justifyContent: "flex-end",
            direction: ctx.direction,
            zIndex: 50,
          }}
        >
          <View
            style={{
              backgroundColor: ctx.theme.surface,
              borderTopLeftRadius: 18,
              borderTopRightRadius: 18,
              padding: 18,
              rowGap: 12,
            }}
          >
            <Text style={{ ...aligned, color: ctx.theme.muted, fontSize: 12 }}>
              {outboxCount}
            </Text>
            <Text style={{ ...aligned, color: ctx.theme.ink, fontSize: 18, fontWeight: "700" }}>
              {strings.composer.pickupHandoff}
            </Text>
            <TextInput
              accessibilityLabel={strings.composer.confirmedQuantity}
              placeholder={strings.composer.confirmedQuantityPlaceholder}
              value={pickupHandoffQuantity}
              onChangeText={setPickupHandoffQuantity}
              keyboardType="number-pad"
              style={{
                ...aligned,
                borderWidth: 1,
                borderColor: ctx.theme.border,
                borderRadius: 10,
                padding: 12,
                color: ctx.theme.ink,
              }}
            />
            <TextInput
              accessibilityLabel={strings.composer.handoverContactName}
              placeholder={strings.composer.handoverContactPlaceholder}
              value={pickupHandoffContactName}
              onChangeText={setPickupHandoffContactName}
              style={{
                ...aligned,
                borderWidth: 1,
                borderColor: ctx.theme.border,
                borderRadius: 10,
                padding: 12,
                color: ctx.theme.ink,
              }}
            />
            <TextInput
              accessibilityLabel={strings.composer.handoverNotes}
              placeholder={strings.composer.handoverNotesPlaceholder}
              value={pickupHandoffNotes}
              onChangeText={setPickupHandoffNotes}
              multiline
              style={{
                ...aligned,
                borderWidth: 1,
                borderColor: ctx.theme.border,
                borderRadius: 10,
                padding: 12,
                minHeight: 72,
                color: ctx.theme.ink,
              }}
            />
            <TextInput
              accessibilityLabel={strings.composer.receiptContext}
              placeholder={strings.composer.pickupReceiptPlaceholder}
              value={pickupHandoffReceiptContext}
              onChangeText={setPickupHandoffReceiptContext}
              multiline
              style={{
                ...aligned,
                borderWidth: 1,
                borderColor: ctx.theme.border,
                borderRadius: 10,
                padding: 12,
                minHeight: 72,
                color: ctx.theme.ink,
              }}
            />
            <FxRow gap={MOBILE_V2_SPACING.md}>
              <FxButton
                theme={ctx.theme}
                variant="soft"
                onPress={() => setPickupHandoffSheet(null)}
                testID="mobile-action-composer-close"
              >
                {strings.confirm.cancelButton}
              </FxButton>
              <View style={{ flex: 1 }} />
              <FxButton
                theme={ctx.theme}
                variant="success"
                onPress={() => {
                  if (pickupHandoffSheet === null) return;
                  const quantity = Number(normalizeFieldOpsDigits(pickupHandoffQuantity));
                  if (!Number.isFinite(quantity) || quantity <= 0) return;
                  submitPickupCloseout(pickupHandoffSheet, "completed", undefined, {
                    confirmedQuantity: quantity,
                    handoverContactName: pickupHandoffContactName,
                    handoverNotes: pickupHandoffNotes,
                    receiptContext: pickupHandoffReceiptContext,
                  });
                  setPickupHandoffSheet(null);
                }}
                testID="mobile-action-composer-queue"
              >
                {strings.composer.queueAction}
              </FxButton>
            </FxRow>
          </View>
        </View>
      ) : null}
      {pickupFailureComposerSheet !== null ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            backgroundColor: "rgba(0,0,0,0.35)",
            justifyContent: "flex-end",
            direction: ctx.direction,
            zIndex: 50,
          }}
        >
          <View
            style={{
              backgroundColor: ctx.theme.surface,
              borderTopLeftRadius: 18,
              borderTopRightRadius: 18,
              padding: 18,
              rowGap: 12,
            }}
          >
            <Text style={{ ...aligned, color: ctx.theme.muted, fontSize: 12 }}>
              {outboxCount}
            </Text>
            <Text style={{ ...aligned, color: ctx.theme.ink, fontSize: 18, fontWeight: "700" }}>
              {strings.composer.pickupFailure}
            </Text>
            <FxRow gap={MOBILE_V2_SPACING.sm} wrap>
              {pickupFailureReasons.map((reason) => (
                <Pressable
                  key={reason.key}
                  accessibilityRole="button"
                  accessibilityState={{ selected: pickupFailureReason === reason.key }}
                  onPress={() => setPickupFailureReason(reason.key)}
                  style={({ pressed }) => [
                    {
                      borderWidth: 1,
                      borderColor:
                        pickupFailureReason === reason.key ? ctx.theme.accent : ctx.theme.border,
                      borderRadius: 999,
                      paddingVertical: 8,
                      paddingHorizontal: 12,
                      backgroundColor:
                        pickupFailureReason === reason.key ? ctx.theme.accentSoft : ctx.theme.surface,
                    },
                    pressed ? { opacity: 0.78 } : null,
                  ]}
                >
                  <Text style={{ ...aligned, color: ctx.theme.ink, fontWeight: "600" }}>{reason.label}</Text>
                </Pressable>
              ))}
            </FxRow>
            {pickupFailureReason ? (
              <Text style={{ ...aligned, color: ctx.theme.muted }}>
                {formatFieldOpsTemplate(strings.composer.selected, { value: getMobileV2PickupFailureReasonLabel(pickupFailureReason, pickupFailureReasons) }, ctx.locale)}
              </Text>
            ) : null}
            <TextInput
              accessibilityLabel={strings.composer.pickupFailureNotes}
              placeholder={strings.composer.pickupFailureNotesPlaceholder}
              value={pickupFailureNotes}
              onChangeText={setPickupFailureNotes}
              multiline
              style={{
                ...aligned,
                borderWidth: 1,
                borderColor: ctx.theme.border,
                borderRadius: 10,
                padding: 12,
                minHeight: 86,
                color: ctx.theme.ink,
              }}
            />
            <FxRow gap={MOBILE_V2_SPACING.md}>
              <FxButton
                theme={ctx.theme}
                variant="soft"
                onPress={() => setPickupFailureComposerSheet(null)}
                testID="mobile-action-composer-close"
              >
                {strings.confirm.cancelButton}
              </FxButton>
              <View style={{ flex: 1 }} />
              <FxButton
                theme={ctx.theme}
                variant="danger"
                onPress={() => {
                  if (pickupFailureComposerSheet === null) return;
                  if (!pickupFailureReason.trim()) return;
                  submitPickupCloseout(pickupFailureComposerSheet, "failed", pickupFailureNotes.trim());
                  setPickupFailureComposerSheet(null);
                  setPickupFailureNotes("");
                }}
                testID="mobile-action-composer-queue"
              >
                {strings.composer.queueAction}
              </FxButton>
            </FxRow>
          </View>
        </View>
      ) : null}
      {hub.sheets}
      <MobileV2NoteSheet
        theme={ctx.theme}
        visible={pickupFailureNoteSheet !== null}
        onClose={() => setPickupFailureNoteSheet(null)}
        title={strings.composer.pickupFailure}
        subtitle={
          pickupFailureNoteSheet !== null
            ? formatFieldOpsTemplate(strings.pickupDetail.failureSubtitle, { merchant: pickupFailureNoteSheet.merchant, reason: getMobileV2PickupFailureReasonLabel(pickupFailureReason, pickupFailureReasons) }, ctx.locale)
            : undefined
        }
        prompt={strings.pickupDetail.failurePrompt}
        placeholder={strings.pickupDetail.failurePlaceholder}
        value={pickupFailureNotes}
        onChangeValue={setPickupFailureNotes}
        confirmLabel={strings.pickupDetail.recordFailure}
        destructive
        onConfirm={() => {
          if (pickupFailureNoteSheet === null) return;
          submitPickupCloseout(pickupFailureNoteSheet, "failed", pickupFailureNotes.trim());
          setPickupFailureNoteSheet(null);
          setPickupFailureNotes("");
        }}
      />

      {reassignOpen ? (
        <MobileV2StopReassignSheet
          theme={ctx.theme}
          locale={ctx.locale}
          stopId={activeStopId}
          customer={liveStop.customerName}
          candidates={reassignCandidates}
          onClose={() => setReassignOpen(false)}
        />
      ) : null}
      <MobileV2NoteSheet
        theme={ctx.theme}
        visible={routeViewName !== null}
        onClose={() => setRouteViewName(null)}
        title={strings.route.saveView}
        prompt={strings.route.saveViewPrompt}
        placeholder={strings.route.saveViewPlaceholder}
        value={routeViewName ?? ""}
        onChangeValue={setRouteViewName}
        confirmLabel={strings.route.saveView}
        onConfirm={() => {
          void routeSavedViews.save(routeViewName ?? "", routeViewSettings).then(
            (view) => {
              setRouteActiveViewId(view.id);
              setRouteViewName(null);
              setToast({ id: `view-saved-${Date.now()}`, message: strings.route.viewSaved, kind: "success" });
            },
            () => setToast({ id: `view-save-failed-${Date.now()}`, message: strings.route.viewSaveFailed, kind: "danger" }),
          );
        }}
      />
      <MobileV2NoteSheet
        theme={ctx.theme}
        visible={tripSealSheet !== null}
        onClose={() => setTripSealSheet(null)}
        title={strings.trips.sealEntryTitle}
        prompt={strings.trips.sealEntryPrompt}
        placeholder={strings.trips.sealEntryPlaceholder}
        value={tripSealNo}
        onChangeValue={setTripSealNo}
        confirmLabel={strings.trips.sealEntryConfirm}
        onConfirm={() => {
          if (tripSealSheet === null) return;
          const sealNo = tripSealNo.trim();
          advanceTripStageWithReadback({
            trip: tripSealSheet,
            nextStage: "sealed",
            sealNo,
            successMessage: formatFieldOpsTemplate(strings.trips.sealVerified, { seal: sealNo }, ctx.locale),
          });
          setTripSealSheet(null);
        }}
      />

      {/* F13 — hold-queue destroy operator-note sheet. The destroy
          decision requires a real, non-empty note (sent as
          submit_fieldops_hold_decision_v1 p_note). */}
      <MobileV2NoteSheet
        theme={ctx.theme}
        visible={holdNoteSheet !== null}
        onClose={() => setHoldNoteSheet(null)}
        title={strings.holdQueueScreen.destroyTitle}
        subtitle={
          holdNoteSheet !== null
            ? formatFieldOpsTemplate(strings.holdQueueScreen.irreversible, { parcel: holdNoteSheet.parcel }, ctx.locale)
            : undefined
        }
        prompt={strings.holdQueueScreen.destroyPrompt}
        placeholder={strings.holdQueueScreen.destroyPlaceholder}
        value={holdNoteText}
        onChangeValue={setHoldNoteText}
        confirmLabel={strings.holdQueueScreen.destroyConfirm}
        destructive
        onConfirm={() => {
          if (holdNoteSheet === null) return;
          applyHoldDecision(holdNoteSheet.holdId, "destroy", holdNoteText.trim());
          setHoldNoteSheet(null);
          setHoldNoteText("");
        }}
      />
    </>
  );
}

function isLoginEntryRequested(): boolean {
  if (typeof window === "undefined" || typeof window.location === "undefined") {
    return false;
  }
  try {
    return new URL(window.location.href).searchParams.get("start") === "login";
  } catch {
    return false;
  }
}

/**
 * Optional pre-PreviewBody login gate. Reachable only via the explicit
 * URL query param `?v2=preview&start=login` so the production default
 * (boot directly into Tasks) is preserved. Lets human-flow E2E tests
 * exercise the V2 login form (employee-id → OTP → submit) from the
 * app entry point without changing the production cutover path.
 *
 * The gate uses local component state — no supabase auth call — so it
 * remains preview-safe. Once both steps validate, the gate flips its
 * `signedIn` flag and the underlying `PreviewBody` mounts.
 */
function PreviewLoginGate({ children }: { readonly children: React.ReactNode }): React.ReactElement {
  const ctx = useMobileV2Theme();
  const [signedIn, setSignedIn] = React.useState(false);
  const [step, setStep] = React.useState<MobileV2LoginStep>("emp");
  const [employeeId, setEmployeeId] = React.useState("");
  const [otp, setOtp] = React.useState("");
  if (signedIn) return <>{children}</>;
  return (
    <MobileV2LoginScreen
      theme={ctx.theme}
      locale={ctx.locale}
      brandGlyph="M"
      step={step}
      employeeId={employeeId}
      otp={otp}
      otpMaskedPhone="•••• 4128"
      versionLabel={getStrings(resolveLocaleCode(ctx.locale)).login.previewVersion}
      onEmployeeIdChange={setEmployeeId}
      onOtpChange={setOtp}
      onGoToSignup={() => {
        /* preview-only — production routes to the V2 signup screen */
      }}
      onSubmit={() => {
        if (step === "emp") {
          setStep("otp");
          return;
        }
        setSignedIn(true);
      }}
    />
  );
}

export function MobileV2PreviewScreen(): React.ReactElement {
  const storage = React.useMemo(() => createFieldOpsStorage(), []);
  // Build the QueryClient once. In production this would also wire a
  // supabase client; the preview keeps supabase=null so RPC hooks resolve
  // through their fallback path against placeholder env mode.
  const queryClient = React.useMemo(() => new QueryClient(buildMobileV2QueryClientOptions()), []);
  // Active role hardcoded to 'driver' in preview; production resolves it
  // from auth_get_active_role_v1 + drawer role switcher.
  const rpcContext = React.useMemo(
    () => ({
      supabase: null,
      activeRole: "driver" as MobileV2Role,
      policyContext: {} as Record<string, unknown>,
    }),
    [],
  );
  const startAtLogin = isLoginEntryRequested();
  return (
    <SafeAreaProvider>
      <QueryClientProvider client={queryClient}>
        <MobileV2RpcProvider value={rpcContext}>
          <MobileV2ThemeProvider storage={storage}>
            {startAtLogin ? (
              <PreviewLoginGate>
                <PreviewBody timeZone={null} />
              </PreviewLoginGate>
            ) : (
              <PreviewBody timeZone={null} />
            )}
          </MobileV2ThemeProvider>
        </MobileV2RpcProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

// ---------------------------------------------------------------------------
// Native / production V2 shell entry point.
//
// Closes audit P0 #1 (docs/ops/evidence/2026-05-13/mobile-v2-fieldops-parity-audit/
// README.md). Unlike `MobileV2PreviewScreen` (which is a static showcase
// reachable via `?v2=preview` on web with `supabase=null`), this entry
// point is the production native cutover target: when `mobile_shell_policy.
// v2_enabled` resolves to TRUE, `apps/fieldops/App.tsx` mounts this
// component with the live supabase client + outbox + resolved active
// role wired in.
//
// Behavioral parity with the preview screen
// -----------------------------------------
// We deliberately reuse `PreviewBody` for the visual / interaction layer
// so the audit gallery and the production native shell render the same
// chrome / nav / surfaces. The only difference is the `MobileV2RpcProvider`
// value: in preview it carries `supabase=null` (RPC hooks short-circuit
// to fixtures), here it carries the live supabase client + outbox handle
// so every mutation hook is offline-first via the shared outbox.
//
// Outbox drainer
// --------------
// `useMobileV2OutboxDrainer` is mounted at the shell root inside
// `MobileV2NativeShellBody` so queued mutations drain on connectivity
// restore and on a low-frequency tick while honoring mobile_sync_policy.
// The drainer is a no-op when `outbox` is undefined.
// ---------------------------------------------------------------------------

export interface MobileV2NativeShellProps {
  readonly timeZone: string | null;
  /** Live supabase client (created via createMobileClient). */
  readonly supabase: SupabaseLikeClient;
  /** App-level registered device id from the canonical Mobile shell. */
  readonly deviceId?: string | null;
  /** Resolved active role from auth_get_active_role_v1. Defaults to "driver". */
  readonly activeRole?: MobileV2Role;
  /** Optional offline outbox handle. Drainer mounts a no-op when omitted. */
  readonly outbox?: MobileV2OutboxDrainBundle;
  /** Optional policy context (correlation_id, organization_id, etc.). */
  readonly policyContext?: Record<string, unknown>;
  /** Tenant display name shown in the production driver context header (#3006). */
  readonly tenantName?: string | null;
  /** Optional tenant brand override for the production driver context header (#3006). */
  readonly brandName?: string | null;
  /** Allow-listed policy notice code from mobile_shell_policy (#3006). */
  readonly policyNoticeCode?: MobileV2PolicyNoticeCode | null;
  /**
   * Optional QueryClient. Production callers (App.tsx) own the V1
   * QueryClient; the V2 shell needs its own client so cache keys do
   * not collide between V1 and V2 surfaces. When omitted, the shell
   * builds a fresh client with `buildMobileV2QueryClientOptions()`.
   */
  readonly queryClient?: QueryClient;
  /**
   * App theme resolved once in App.tsx `MobileThemeBoot` from the theme the
   * V2 provider reports (#992), or the tenant display policy before that.
   * These cover the backdrop and the status bar until the V2 prefs load.
   */
  readonly selectedThemeMode?: MobileThemeMode;
  readonly themeTokens?: ThemeTokens;
  readonly appliedTheme?: AppliedTheme;
  /** App-owned outbox, cache and query stores that sign-out clears (#986). */
  readonly localStores: MobileV2LocalStores;
  /** #1030: the app's cache store, which keeps the last good lookup lists for offline use. */
  readonly lookupCache?: MobileV2LookupCache;
  /** #992: tenant display policy from App.tsx; the V2 theme and Display choices follow it. */
  readonly displayPolicy?: MobileDisplayPolicy;
  /** #991: optional key-value store for actor-scoped stop incident receipts; defaults to localStores.cacheStore when compatible. */
  readonly incidentCacheStore?: KeyValueStore;
}

/**
 * System chrome (#1440): the status bar, and on web the browser theme-color,
 * follow the V2 theme once loaded. Before that the status bar follows the app
 * theme. On web this reports the V2 colour to App.tsx MobileThemeBoot, the one
 * theme-color writer (null while the V2 theme loads, so nothing is written);
 * unmounting hands the theme-color back to the app theme.
 */
function MobileV2NativeStatusBar(props: {
  readonly selectedThemeMode?: MobileThemeMode;
  readonly appliedTheme?: AppliedTheme;
}): React.ReactElement {
  const { isHydrated, themeKey } = useMobileV2Theme();
  const chrome = toMobileV2SystemChrome(themeKey);
  useReportMobileWebThemeColor(isHydrated ? chrome.webThemeColor : null);
  if (isHydrated) return <StatusBar style={chrome.statusBarStyle} />;
  if (props.selectedThemeMode === "system" || props.appliedTheme === undefined) return <StatusBar style="auto" />;
  return <StatusBar style={props.appliedTheme === "dark" ? "light" : "dark"} />;
}

/**
 * Minimal supabase client surface consumed by RPC hooks. Kept as a
 * structural alias so this module does not pull `@supabase/supabase-js`
 * into its type imports — App.tsx already owns that import.
 */
export type SupabaseLikeClient = NonNullable<
  React.ComponentProps<typeof MobileV2RpcProvider>["value"]["supabase"]
>;

/**
 * Production-shell body. Runs INSIDE the V2 providers so it can read the
 * live supabase client + outbox from the RPC context and feed
 * `PreviewBody` REAL connectivity / outbox / session props.
 *
 * Engineering audit B1 + B3: this is the seam where the production
 * shell's `online`/`queueCount` indicator, More-screen outbox panel,
 * sign-out and manual-sync stop being fabricated constants / no-ops and
 * become wired to the device network state + the live outbox + the
 * supabase auth session.
 */
function MobileV2NativeShellBody(props: {
  readonly timeZone: string | null;
  readonly outbox: MobileV2OutboxDrainBundle | undefined;
  readonly activeRole: MobileV2Role;
  readonly deviceId?: string | null;
  readonly onActiveRoleChange: (role: MobileV2Role) => void;
  readonly onActiveRoleResolved: (resolved: boolean) => void;
  readonly localStores: MobileV2LocalStores;
  readonly incidentCacheStore: KeyValueStore | null;
  readonly tenantName?: string | null;
  readonly brandName?: string | null;
  readonly policyNoticeCode?: MobileV2PolicyNoticeCode | null;
}): React.ReactElement {
  const rpcCtx = useMobileV2Rpc();
  const queryClient = useQueryClient();
  const outbox = props.outbox;
  const storage = React.useMemo(() => createFieldOpsStorage(), []);
  const [storedDeviceId, setStoredDeviceId] = React.useState<string | null>(null);
  const deviceId = resolveMobileV2NativeShellDeviceId(props.deviceId, storedDeviceId);
  const { locale: displayLocale } = useMobileV2Theme();
  useMobileBackgroundLocationTracking({
    client: rpcCtx.supabase,
    policyContext: rpcCtx.policyContext,
    deviceId,
    enabled: Platform.OS !== "web" && deviceId !== null,
    locale: displayLocale,
  });
  const [deviceRegistrationFailed, setDeviceRegistrationFailed] = React.useState(false);
  const deviceRegistrationAttemptedRef = React.useRef(false);
  const [deviceRegistrationInFlight, setDeviceRegistrationInFlight] = React.useState(false);
  const deviceRegistrationInFlightRef = React.useRef(false);
  const syncedPushTokenRef = React.useRef<string | null>(null);
  const failedPushTokenRef = React.useRef<string | null>(null);
  const isMountedRef = React.useRef(true);
  const [activeDriverShift, setActiveDriverShift] = React.useState<MobileV2ActiveDriverShift | null>(null);
  const [shiftMutating, setShiftMutating] = React.useState(false);
  const [shiftErrorCode, setShiftErrorCode] = React.useState<MobileV2SessionMessageCode | null>(null);
  const shiftMutationInFlightRef = React.useRef(false);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    syncedPushTokenRef.current = null;
    failedPushTokenRef.current = null;
  }, [rpcCtx.supabase]);

  React.useEffect(() => {
    let mounted = true;
    void Promise.all([
      storage.getItem(MOBILE_V2_DEVICE_ID_STORAGE_KEY),
      storage.getItem(MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY),
    ]).then(([storedDeviceId, storedShift]) => {
      if (!mounted) return;
      setStoredDeviceId(storedDeviceId);
      setActiveDriverShift(readMobileV2ActiveDriverShift(storedShift));
    });
    return () => {
      mounted = false;
    };
  }, [storage]);

  // Device network reachability (expo-network). Seeded on mount and kept
  // current via the network-state listener.
  const [networkState, setNetworkState] = React.useState<Network.NetworkState | null>(null);
  React.useEffect(() => {
    let mounted = true;
    Network.getNetworkStateAsync()
      .then((next) => {
        if (mounted) setNetworkState(next);
      })
      .catch(() => {
        // Permission denial / boot race — fall back to "offline" (the
        // connectivity resolver fail-closes on a null state).
        if (mounted) setNetworkState(null);
      });
    const sub = Network.addNetworkStateListener((next) => {
      if (mounted) setNetworkState(next);
    });
    return () => {
      mounted = false;
      sub?.remove?.();
    };
  }, []);

  // Live outbox depth — polled on a low-frequency tick so the shell
  // badge reflects queued writes as the drainer flushes them.
  // Reads only the local device outbox, so networkMode must stay "always"
  // or TanStack Query pauses refreshes while navigator.onLine is false.
  const queueCountQuery = useQuery<number>({
    queryKey: ["mobile-v2", "native-shell", "outbox-count"],
    queryFn: async () => (outbox !== undefined ? outbox.countPending() : 0),
    enabled: outbox !== undefined,
    networkMode: "always",
    refetchInterval: 15_000,
    initialData: 0,
    initialDataUpdatedAt: 0,
  });

  // Live outbox rows for the More panel and full Sync Queue screen.
  const outboxRowsQuery = useQuery<ReadonlyArray<MobileV2RawOutboxSyncEntry>>({
    queryKey: ["mobile-v2", "native-shell", "outbox-entries"],
    queryFn: async () => {
      if (outbox?.list === undefined) return [];
      const rows = await outbox.list({ limit: 12 });
      return rows.map((r) =>
        Object.freeze({
          id: r.id,
          rpc: r.rpc,
          status: r.status,
          created_at: r.created_at,
          args: r.args,
          attempt_count: r.attempt_count,
          last_error: r.last_error,
        }),
      );
    },
    enabled: outbox?.list !== undefined,
    networkMode: "always",
    refetchInterval: 15_000,
    initialData: [] as ReadonlyArray<MobileV2RawOutboxSyncEntry>,
    initialDataUpdatedAt: 0,
  });

  const [syncing, setSyncing] = React.useState(false);
  const [lastSyncMs, setLastSyncMs] = React.useState<number | null>(null);
  const outboxEntries = React.useMemo(
    () => projectMobileV2OutboxEntries(outboxRowsQuery.data ?? [], Date.now()),
    [outboxRowsQuery.data],
  );
  const syncQueueEntries = React.useMemo(
    () => projectMobileV2SyncQueueEntries(outboxRowsQuery.data ?? []),
    [outboxRowsQuery.data],
  );
  // #2200: whether any non-retriable entry is held, beyond the 12 rows above.
  // Under the "outbox-entries" key so every outbox refresh also refreshes it.
  const deadOutboxQuery = useQuery<boolean>({
    queryKey: ["mobile-v2", "native-shell", "outbox-entries", "dead"],
    queryFn: async () => {
      if (outbox?.list === undefined) return false;
      return (await outbox.list({ status: ["dead"], limit: 1 })).length > 0;
    },
    enabled: outbox?.list !== undefined,
    networkMode: "always",
    refetchInterval: 15_000,
    initialData: false,
    initialDataUpdatedAt: 0,
  });

  const connectivity = React.useMemo<MobileV2Connectivity>(
    () =>
      buildMobileV2Connectivity({
        networkState,
        queueCount: queueCountQuery.data ?? 0,
        syncing,
      }),
    [networkState, queueCountQuery.data, syncing],
  );

  useMobileV2OutboxDrainer({ outbox, deviceId, online: connectivity.online });

  const pushDeviceEligible = isMobilePushDeviceEligible({
    platform: Platform.OS,
    isDevice: Boolean(Device.isDevice),
  });
  const pushPolicyContext = rpcCtx.policyContext ?? ({} as Record<string, unknown>);
  const mobilePushPolicyQuery = useQuery({
    queryKey: ["mobile-v2", "native-shell", "mobile-push-policy", pushPolicyContext],
    queryFn: () => {
      if (rpcCtx.supabase === null) return null;
      return resolvePolicyRow(rpcCtx.supabase, "resolve_mobile_push_policy", pushPolicyContext);
    },
    enabled: rpcCtx.supabase !== null && connectivity.online && pushDeviceEligible,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const mobilePushPolicy = React.useMemo(() => {
    const row = mobilePushPolicyQuery.data;
    const value =
      row !== null && typeof row === "object" && !Array.isArray(row) && "value" in row
        ? (row as { value?: unknown }).value
        : null;
    return normalizeMobilePushPolicy(value ?? null);
  }, [mobilePushPolicyQuery.data]);
  const [notificationsAllowedCount, setNotificationsAllowedCount] = React.useState(0);
  const handleNotificationsAllowed = React.useCallback(() => setNotificationsAllowedCount((count) => count + 1), []);
  const expoPushToken = useMobilePushTokenLifecycle({
    retryKey: notificationsAllowedCount,
    enabledSession: rpcCtx.supabase !== null,
    online: connectivity.online,
    policy: mobilePushPolicy,
    platform: Platform.OS,
    isDevice: Boolean(Device.isDevice),
    constants: Constants,
    onError: logDebugFailure,
  });
  const mobilePushPolicyRef = React.useRef(mobilePushPolicy);
  mobilePushPolicyRef.current = mobilePushPolicy;
  const expoPushTokenRef = React.useRef<string | null>(expoPushToken);
  expoPushTokenRef.current = expoPushToken;

  const registerNativeDevice = React.useCallback(
    async (input: {
      readonly pushToken: string | null;
      readonly reason: "startup" | "push_token_sync";
    }): Promise<string> => {
      if (rpcCtx.supabase === null) {
        throw new Error("Device registration requires a live session.");
      }
      const existingId = normalizeMobileV2DeviceId(
        await storage.getItem(MOBILE_V2_DEVICE_ID_STORAGE_KEY),
      );
      let installId = normalizeMobileV2DeviceId(
        await storage.getItem(MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY),
      );
      if (installId === null) {
        installId = Crypto.randomUUID();
        await storage.setItem(MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY, installId);
      }

      const deviceIdentifierSha256 = await Crypto.digestStringAsync(
        Crypto.CryptoDigestAlgorithm.SHA256,
        installId,
      );
      const deviceLabel =
        typeof (Constants as unknown as { deviceName?: unknown }).deviceName === "string"
          ? ((Constants as unknown as { deviceName: string }).deviceName.trim() || null)
          : null;
      const normalizedPushToken = normalizePushToken(input.pushToken);
      // Flush any offline-sign-out push-token clear BEFORE registering this session's device.
      await flushPendingPushTokenClear(storage, async (fn, args) =>
        await (rpcCtx.supabase as unknown as {
          rpc: (name: string, params: Record<string, unknown>) => PromiseLike<{ error?: unknown }>;
        }).rpc(fn, args),
      ).catch(() => undefined);
      const { data, error } = await (rpcCtx.supabase as unknown as {
        rpc: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: unknown; error: { message?: string } | null }>;
      }).rpc("register_user_device_v1", await withMobileV2Attestation(rpcCtx, "register_user_device_v1", {
        p_device: buildMobileV2NativeDeviceRegistrationPayload({
          deviceIdentifierSha256,
          platform: Platform.OS,
          deviceLabel,
          pushToken: normalizedPushToken,
          appVersion: Constants.expoConfig?.version ?? null,
          osVersion: String(Platform.Version),
          expoSdk: Constants.expoConfig?.sdkVersion ?? null,
          expoRuntime:
            typeof (Constants.expoConfig as { runtimeVersion?: unknown } | null | undefined)?.runtimeVersion === "string"
              ? (Constants.expoConfig as { runtimeVersion: string }).runtimeVersion
              : null,
        }),
      }));
      if (error !== null && error !== undefined) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      const nextDeviceId =
        row !== null &&
        typeof row === "object" &&
        "device_id" in row &&
        typeof (row as { device_id?: unknown }).device_id === "string"
          ? normalizeMobileV2DeviceId((row as { device_id: string }).device_id)
          : null;
      if (nextDeviceId === null) {
        throw new Error("Device registration did not return a device id.");
      }
      if (existingId !== nextDeviceId) {
        await storage.setItem(MOBILE_V2_DEVICE_ID_STORAGE_KEY, nextDeviceId);
      }
      if (normalizedPushToken !== null) {
        // Persist the push token only after the server accepted this registration.
        await rememberStoredPushToken(storage, normalizedPushToken).catch(() => undefined);
        syncedPushTokenRef.current = normalizedPushToken;
        failedPushTokenRef.current = null;
        const activePushPolicy = mobilePushPolicyRef.current;
        if (activePushPolicy.emitLogEvents && outbox !== undefined) {
          await outbox
            .enqueue({
              rpc: "ui_log_events_v1",
              args: {
                p_events: sanitizeMobileUiEventsForEnqueue([
                  buildMobilePushTokenSyncedEvent({
                    platform: Platform.OS,
                    deviceId: nextDeviceId,
                    provider: activePushPolicy.provider,
                    reason: input.reason,
                  }),
                ]),
                p_app: "mobile",
              },
            })
            .catch((enqueueError: unknown) => {
              logDebugFailure("failed to log push token sync", enqueueError);
            });
        }
      }
      return nextDeviceId;
    },
    [
      outbox,
      rpcCtx.attestRpc,
      rpcCtx.supabase,
      storage,
    ],
  );

  React.useEffect(() => {
    if (!connectivity.online || rpcCtx.supabase === null) return;
    const supabase = rpcCtx.supabase as unknown as {
      rpc: (name: string, params: Record<string, unknown>) => PromiseLike<{ error?: unknown }>;
    };
    void flushPendingPushTokenClear(storage, async (fn, args) => await supabase.rpc(fn, args)).catch(() => undefined);
  }, [connectivity.online, rpcCtx.supabase, storage]);

  React.useEffect(() => {
    if (rpcCtx.supabase === null) return;
    if (!connectivity.online) {
      deviceRegistrationAttemptedRef.current = false;
      failedPushTokenRef.current = null;
      return;
    }
    if (deviceId !== null) {
      setDeviceRegistrationFailed(false);
      return;
    }
    if (deviceRegistrationInFlightRef.current) return;
    if (deviceRegistrationAttemptedRef.current) return;
    deviceRegistrationAttemptedRef.current = true;
    deviceRegistrationInFlightRef.current = true;
    setDeviceRegistrationInFlight(true);

    void (async () => {
      const stored = normalizeMobileV2DeviceId(await storage.getItem(MOBILE_V2_DEVICE_ID_STORAGE_KEY));
      if (stored !== null) {
        if (isMountedRef.current) setStoredDeviceId(stored);
        return;
      }

      const nextDeviceId = await registerNativeDevice({
        pushToken: expoPushTokenRef.current,
        reason: "startup",
      });
      if (isMountedRef.current) {
        setStoredDeviceId(nextDeviceId);
        setDeviceRegistrationFailed(false);
      }
    })()
      .catch(() => {
        deviceRegistrationAttemptedRef.current = false;
        if (isMountedRef.current) setDeviceRegistrationFailed(true);
      })
      .finally(() => {
        deviceRegistrationInFlightRef.current = false;
        if (isMountedRef.current) setDeviceRegistrationInFlight(false);
      });
  }, [connectivity.online, deviceId, registerNativeDevice, rpcCtx.supabase, storage]);

  React.useEffect(() => {
    if (!connectivity.online) {
      failedPushTokenRef.current = null;
      return;
    }
    if (
      !shouldSyncMobilePushToken({
        ready: rpcCtx.supabase !== null,
        online: connectivity.online,
        deviceId,
        pushToken: expoPushToken,
        syncedPushToken: syncedPushTokenRef.current,
        failedPushToken: failedPushTokenRef.current,
        isPending: deviceRegistrationInFlight || deviceRegistrationInFlightRef.current,
      })
    ) {
      return;
    }
    const tokenToSync = expoPushToken;
    if (tokenToSync === null) return;
    deviceRegistrationInFlightRef.current = true;
    setDeviceRegistrationInFlight(true);

    void registerNativeDevice({
      pushToken: tokenToSync,
      reason: "push_token_sync",
    })
      .catch((error: unknown) => {
        failedPushTokenRef.current = tokenToSync;
        logDebugFailure("failed to sync push token", error);
      })
      .finally(() => {
        deviceRegistrationInFlightRef.current = false;
        if (isMountedRef.current) setDeviceRegistrationInFlight(false);
      });
  }, [
    connectivity.online,
    deviceId,
    deviceRegistrationInFlight,
    expoPushToken,
    registerNativeDevice,
    rpcCtx.supabase,
  ]);

  // Real sign-out: the shared FieldOps lifecycle clears this driver's local data, then ends the local session.
  const localStores = props.localStores;
  const handleSignOut = React.useCallback(async (): Promise<void> => {
    const client = rpcCtx.supabase;
    if (client === null) throw new Error("Sign out needs a live session");
    await signOutMobileV2({
      auth: client.auth,
      rpc: async (fn, args) =>
        await (client as unknown as {
          rpc: (name: string, params: Record<string, unknown>) => PromiseLike<{ error?: unknown }>;
        }).rpc(fn, args),
      stores: localStores,
      storage,
      shellQueryClient: queryClient,
    });
  }, [localStores, queryClient, rpcCtx.supabase, storage]);

  // Real manual sync — drain the offline outbox through the live client.
  const handleManualSync = React.useCallback(async (): Promise<MobileV2OutboxDrainResult | undefined> => {
    if (outbox === undefined || rpcCtx.supabase === null) return undefined;
    setSyncing(true);
    try {
      const result = await drainMobileV2Outbox({
        supabase: rpcCtx.supabase,
        outbox,
        deviceId,
        force: true,
        trigger: "manual",
        attestRpc: rpcCtx.attestRpc,
        onSucceeded: rpcCtx.onOutboxEntrySucceeded,
        readSyncPolicy: rpcCtx.readSyncPolicy,
      });
      if (result.skippedByPolicy === true) return result;
      await refreshMobileV2QueriesAfterOutboxDrain({ queryClient, result, force: true });
      if (result.succeeded > 0) setLastSyncMs(Date.now());
      return result;
    } finally {
      setSyncing(false);
      void queueCountQuery.refetch();
      void outboxRowsQuery.refetch();
      void deadOutboxQuery.refetch();
    }
  }, [outbox, deviceId, rpcCtx.onOutboxEntrySucceeded, rpcCtx.supabase, rpcCtx.attestRpc, rpcCtx.readSyncPolicy, queryClient, queueCountQuery, outboxRowsQuery, deadOutboxQuery]);

  // #2200: an entry leaves the device once the server accepts its discard report.
  const handleClearDeadOutbox = React.useCallback(async () => {
    try {
      return await clearMobileV2DeadOutbox({
        supabase: rpcCtx.supabase,
        store: localStores.outboxStore,
        deviceId: connectivity.online ? deviceId : null,
      });
    } finally {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["mobile-v2", "native-shell", "outbox-count"] }),
        queryClient.invalidateQueries({ queryKey: ["mobile-v2", "native-shell", "outbox-entries"] }),
      ]);
    }
  }, [connectivity.online, deviceId, localStores.outboxStore, queryClient, rpcCtx.supabase]);

  const handleStartDriverShift = React.useCallback((): void => {
    if (shiftMutationInFlightRef.current || activeDriverShift !== null) {
      return;
    }
    const supabase = rpcCtx.supabase;
    if (supabase === null) {
      setShiftErrorCode("sign_in_required");
      return;
    }
    if (!connectivity.online) {
      setShiftErrorCode("connection_required");
      return;
    }
    if (deviceId === null) {
      setShiftErrorCode("device_registration_required");
      return;
    }
    shiftMutationInFlightRef.current = true;
    setShiftErrorCode(null);
    setShiftMutating(true);
    void (async () => {
      const openedAt = new Date().toISOString();
      const client = getMobileV2SupabaseSchemaClient(supabase, "api") as unknown as {
        rpc: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: unknown; error: { message?: string } | null }>;
      };
      const { data, error } = await client.rpc(
        "open_ops_session_v1",
        await withMobileV2Attestation(rpcCtx, "open_ops_session_v1", {
          p_input: buildMobileV2StartDriverShiftInput({ deviceId, openedAt }),
        }),
      );
      if (error !== null && error !== undefined) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      const opsSessionId =
        row !== null &&
        typeof row === "object" &&
        "ops_session_id" in row &&
        typeof (row as { ops_session_id?: unknown }).ops_session_id === "string"
          ? (row as { ops_session_id: string }).ops_session_id
          : null;
      if (opsSessionId === null || opsSessionId.trim() === "") {
        throw new Error("Driver shift did not return an ops_session_id.");
      }
      const confirmedOpenedAt = await confirmMobileV2DriverShiftStart(client, { opsSessionId, deviceId });
      const nextShift: MobileV2ActiveDriverShift = {
        opsSessionId,
        openedAt: confirmedOpenedAt ?? openedAt,
      };
      await storage.setItem(MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY, JSON.stringify(nextShift));
      setActiveDriverShift(nextShift);
    })()
      .catch((error: unknown) => {
        logDebugFailure("failed to start driver shift", error);
        setShiftErrorCode("shift_start_failed");
      })
      .finally(() => {
        shiftMutationInFlightRef.current = false;
        setShiftMutating(false);
      });
  }, [activeDriverShift, connectivity.online, deviceId, rpcCtx.attestRpc, rpcCtx.supabase, storage]);

  const handleEndDriverShift = React.useCallback((): void => {
    if (shiftMutationInFlightRef.current) {
      return;
    }
    if (rpcCtx.supabase === null) {
      setShiftErrorCode("sign_in_required");
      return;
    }
    const supabase = rpcCtx.supabase;
    if (!connectivity.online) {
      setShiftErrorCode("connection_required");
      return;
    }
    if (activeDriverShift === null) {
      void storage.removeItem(MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY);
      setActiveDriverShift(null);
      return;
    }
    shiftMutationInFlightRef.current = true;
    setShiftErrorCode(null);
    setShiftMutating(true);
    void (async () => {
      const effectiveAt = new Date().toISOString();
      const client = getMobileV2SupabaseSchemaClient(supabase, "api") as unknown as {
        rpc: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: unknown; error: { message?: string } | null }>;
      };
      const { error } = await client.rpc("transition_ops_session_v1", {
        p_input: buildMobileV2EndDriverShiftInput({
          opsSessionId: activeDriverShift.opsSessionId,
          effectiveAt,
        }),
      });
      if (error !== null && error !== undefined) throw error;
      const { data: readbackData, error: readbackError } = await client.rpc(
        "ui_get_resource_v1",
        buildMobileV2OpsSessionReadbackInput(activeDriverShift.opsSessionId),
      );
      if (readbackError !== null && readbackError !== undefined) throw readbackError;
      const readback = parseMobileV2OpsSessionReadback(readbackData);
      if (!mobileV2DriverShiftCloseMatchesReadback(readback, { opsSessionId: activeDriverShift.opsSessionId })) {
        throw new Error(MOBILE_V2_DRIVER_SHIFT_CLOSE_READBACK_FAILED_MESSAGE);
      }
      await storage.removeItem(MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY);
      setActiveDriverShift(null);
    })()
      .catch((error: unknown) => {
        logDebugFailure("failed to end driver shift", error);
        setShiftErrorCode("shift_end_failed");
      })
      .finally(() => {
        shiftMutationInFlightRef.current = false;
        setShiftMutating(false);
      });
  }, [activeDriverShift, connectivity.online, rpcCtx.supabase, storage]);

  const driverShift = React.useMemo<MobileV2DriverShiftPanel>(
    () => ({
      activeOpsSessionId: activeDriverShift?.opsSessionId ?? null,
      openedAt: activeDriverShift?.openedAt ?? null,
      canStart: connectivity.online && deviceId !== null,
      isMutating: shiftMutating,
      deviceRegistrationFailed,
      readinessLabel: null,
      errorCode: shiftErrorCode,
      onStartShift: handleStartDriverShift,
      onEndShift: handleEndDriverShift,
    }),
    [
      activeDriverShift?.openedAt,
      activeDriverShift?.opsSessionId,
      connectivity.online,
      deviceId,
      deviceRegistrationFailed,
      handleEndDriverShift,
      handleStartDriverShift,
      shiftErrorCode,
      shiftMutating,
    ],
  );

  return (
    <PreviewBody
      timeZone={props.timeZone}
      activeRole={props.activeRole}
      onActiveRoleChange={props.onActiveRoleChange}
      onActiveRoleResolved={props.onActiveRoleResolved}
      connectivity={connectivity}
      outboxEntries={outboxEntries}
      syncQueueEntries={syncQueueEntries}
      lastSyncMs={lastSyncMs}
      onSignOut={handleSignOut}
      onManualSync={handleManualSync}
      hasDeadOutboxEntries={deadOutboxQuery.data === true}
      onClearDeadOutbox={handleClearDeadOutbox}
      driverShift={driverShift}
      deviceId={deviceId}
      incidentCacheStore={props.incidentCacheStore}
      tenantName={props.tenantName}
      brandName={props.brandName}
      policyNoticeCode={props.policyNoticeCode}
      onNotificationsAllowed={handleNotificationsAllowed}
    />
  );
}

export function MobileV2NativeShell(
  props: MobileV2NativeShellProps,
): React.ReactElement {
  const storage = React.useMemo(() => createFieldOpsStorage(), []);
  const queryClient = React.useMemo(
    () => props.queryClient ?? new QueryClient(buildMobileV2QueryClientOptions()),
    [props.queryClient],
  );
  const [activeRole, setActiveRole] = React.useState<MobileV2Role>(
    (props.activeRole ?? "driver") as MobileV2Role,
  );
  const [activeRoleResolved, setActiveRoleResolved] = React.useState<boolean>(false);
  const activeRoleStateRef = React.useRef<{
    readonly activeRole: MobileV2Role;
    readonly activeRoleResolved: boolean;
  }>({ activeRole, activeRoleResolved });
  activeRoleStateRef.current = { activeRole, activeRoleResolved };
  const readActiveRoleState = React.useCallback(() => activeRoleStateRef.current, []);
  React.useEffect(() => {
    setActiveRole((props.activeRole ?? "driver") as MobileV2Role);
  }, [props.activeRole]);
  React.useEffect(() => {
    setActiveRoleResolved(false);
  }, [props.supabase]);
  React.useEffect(() => {
    if (!activeRoleResolved || activeRole === "supervisor") return;
    void queryClient
      .cancelQueries({ queryKey: ["mobile-v2", "inbox"] })
      .then(() => queryClient.refetchQueries({ queryKey: ["mobile-v2", "inbox"] }));
  }, [activeRole, activeRoleResolved, queryClient]);
  const observableOutbox = React.useMemo<MobileV2OutboxDrainBundle | undefined>(() => {
    if (props.outbox === undefined) return undefined;
    const source = props.outbox;
    return {
      ...source,
      enqueue: async (input) => {
        const result = await source.enqueue(input);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["mobile-v2", "native-shell", "outbox-count"] }),
          queryClient.invalidateQueries({ queryKey: ["mobile-v2", "native-shell", "outbox-entries"] }),
        ]);
        return result;
      },
    };
  }, [props.outbox, queryClient]);
  // #989: the same device attestation as the older screens, applied at send time.
  const attestRpc = React.useMemo<MobileV2AttestRpc>(() => {
    const supabase = props.supabase;
    const policyContext = props.policyContext ?? ({} as Record<string, unknown>);
    return createMobileAttestRpc({
      client: supabase,
      storage,
      readPolicyRow: () =>
        queryClient.fetchQuery({
          queryKey: ["mobile-v2", "native-shell", "mobile-attestation-policy", policyContext],
          queryFn: () => resolvePolicyRow(supabase, "resolve_mobile_attestation_policy", policyContext),
          staleTime: 60_000,
        }),
      readOnline: async () =>
        buildMobileV2Connectivity({
          networkState: await Network.getNetworkStateAsync().catch(() => null),
          queueCount: 0,
        }).online,
      platform: Platform.OS,
      isDevice: Device.isDevice,
      fallbackResourceId: readMobileV2PolicyContextId(policyContext, "resource_id"),
    });
  }, [props.supabase, props.policyContext, queryClient, storage]);
  const incidentCacheStore = React.useMemo(
    () =>
      resolveMobileV2IncidentCacheStore(
        props.incidentCacheStore,
        props.localStores.cacheStore,
        props.lookupCache,
      ),
    [props.incidentCacheStore, props.localStores.cacheStore, props.lookupCache],
  );
  const incidentOutboxObserver = React.useMemo(
    () => createMobileV2IncidentOutboxObserver(incidentCacheStore, props.supabase),
    [incidentCacheStore, props.supabase],
  );
  // #990: share the mobile_sync_policy reader across both shells so V2
  // reconnect drains and manual sync follow the tenant policy.
  const readSyncPolicy = React.useCallback<MobileV2ReadSyncPolicy>(() => {
    const supabase = props.supabase;
    const policyContext = props.policyContext ?? ({} as Record<string, unknown>);
    return queryClient.fetchQuery({
      queryKey: ["mobile-v2", "native-shell", "mobile-sync-policy", policyContext],
      queryFn: () => readMobileSyncPolicy(supabase, policyContext),
      staleTime: MOBILE_SYNC_POLICY_STALE_TIME_MS,
      retry: false,
    });
  }, [props.supabase, props.policyContext, queryClient]);
  const rpcContext = React.useMemo(
    () => ({
      supabase: props.supabase,
      activeRole,
      activeRoleResolved,
      readActiveRoleState,
      policyContext: props.policyContext ?? ({} as Record<string, unknown>),
      outbox: observableOutbox,
      attestRpc,
      readSyncPolicy,
      onOutboxEntrySucceeded: incidentOutboxObserver,
      lookupCache: props.lookupCache,
      batchCache: props.lookupCache,
    }),
    [
      props.supabase,
      activeRole,
      activeRoleResolved,
      readActiveRoleState,
      props.policyContext,
      observableOutbox,
      attestRpc,
      readSyncPolicy,
      incidentOutboxObserver,
      props.lookupCache,
    ],
  );
  return (
    <SafeAreaProvider style={{ backgroundColor: props.themeTokens?.color.pageBg }}>
      <QueryClientProvider client={queryClient}>
        <MobileV2RpcProvider value={rpcContext}>
          <MobileV2ThemeProvider storage={storage} displayPolicy={props.displayPolicy}>
            <MobileV2NativeStatusBar selectedThemeMode={props.selectedThemeMode} appliedTheme={props.appliedTheme} />
            <MobileV2NativeShellBody
              timeZone={props.timeZone}
              outbox={observableOutbox}
              activeRole={activeRole}
              deviceId={props.deviceId}
              onActiveRoleChange={setActiveRole}
              onActiveRoleResolved={setActiveRoleResolved}
              localStores={props.localStores}
              incidentCacheStore={incidentCacheStore}
              tenantName={props.tenantName}
              brandName={props.brandName}
              policyNoticeCode={props.policyNoticeCode}
            />
          </MobileV2ThemeProvider>
        </MobileV2RpcProvider>
      </QueryClientProvider>
    </SafeAreaProvider>
  );
}

export default MobileV2PreviewScreen;
