import type {
  MobileV2StopParcel,
  MobileV2StopProofCheckpoint,
} from "./mobile-v2-stop-screen";
import type { MobileV2StopCloseoutState } from "./mobile-v2-tasks-types";

export function mobileV2StopProofIsDone(
  proofChecklist: ReadonlyArray<MobileV2StopProofCheckpoint>,
  key: string,
): boolean {
  return proofChecklist.some((checkpoint) => checkpoint.key === key && checkpoint.status === "done");
}

export function resolveMobileV2StopParcelStatus(
  parcel: MobileV2StopParcel,
  proofChecklist: ReadonlyArray<MobileV2StopProofCheckpoint>,
  allParcels: ReadonlyArray<MobileV2StopParcel> = Object.freeze([parcel]),
): MobileV2StopParcel["status"] {
  const hasBackendScannedSubset = allParcels.some((entry) => entry.status === "scanned");
  if (
    parcel.status === "pending" &&
    !hasBackendScannedSubset &&
    mobileV2StopProofIsDone(proofChecklist, "scan")
  ) {
    return "scanned";
  }
  return parcel.status;
}

export type MobileV2StopParcelChoice =
  | { readonly kind: "parcel"; readonly parcel: MobileV2StopParcel }
  | { readonly kind: "none" }
  | { readonly kind: "pick" };

/** #1718: the parcel the driver tapped, and the stop it was tapped on. */
export interface MobileV2StopParcelSelection {
  readonly stopId: string;
  readonly parcelId: string;
}

/**
 * The tapped parcel id on this stop. Pickup, delivery and RTO stops of one
 * shipment share parcel ids, so a tap on another stop never counts here.
 */
export function resolveMobileV2SelectedStopParcelId(
  stopId: string,
  selection: MobileV2StopParcelSelection | null,
): string | null {
  return selection !== null && selection.stopId === stopId ? selection.parcelId : null;
}

/**
 * #1718: the parcel a one-parcel stop action (such as Damage hold) acts on.
 * A lone parcel is taken as is; among several, only the driver's selection
 * on this stop counts, so the action never guesses which parcel is meant.
 */
export function resolveMobileV2StopParcelChoice(
  stopId: string,
  parcels: ReadonlyArray<MobileV2StopParcel>,
  selection: MobileV2StopParcelSelection | null,
): MobileV2StopParcelChoice {
  if (parcels.length === 1) return { kind: "parcel", parcel: parcels[0]! };
  if (parcels.length === 0) return { kind: "none" };
  const selectedId = resolveMobileV2SelectedStopParcelId(stopId, selection);
  const selected = parcels.find((parcel) => parcel.id === selectedId);
  return selected === undefined ? { kind: "pick" } : { kind: "parcel", parcel: selected };
}

export type MobileV2StopParcelDisplayState =
  | "pending"
  | "scanned"
  | "missing"
  | "damaged"
  | "delivered"
  | "failed"
  | "held"
  | "returned"
  | "skipped"
  | "cancelled";

const KNOWN_PARCEL_DISPLAY_STATES: ReadonlySet<string> = new Set([
  "pending",
  "scanned",
  "missing",
  "damaged",
  "delivered",
  "failed",
  "held",
  "returned",
  "skipped",
  "cancelled",
]);

export function resolveMobileV2StopParcelDisplayState(
  parcel: MobileV2StopParcel,
  proofChecklist: ReadonlyArray<MobileV2StopProofCheckpoint>,
  allParcels: ReadonlyArray<MobileV2StopParcel>,
  closeoutState: MobileV2StopCloseoutState,
): MobileV2StopParcelDisplayState {
  const rawState = typeof parcel.state === "string" ? parcel.state.trim().toLowerCase() : "";
  if (rawState !== "" && KNOWN_PARCEL_DISPLAY_STATES.has(rawState)) {
    if (rawState === "pending" && closeoutState === "open") {
      return resolveMobileV2StopParcelStatus(parcel, proofChecklist, allParcels);
    }
    return rawState as MobileV2StopParcelDisplayState;
  }
  const baseStatus = resolveMobileV2StopParcelStatus(parcel, proofChecklist, allParcels);
  if (closeoutState === "open" || baseStatus !== "pending") {
    return baseStatus;
  }
  if (
    closeoutState === "delivered"
    || closeoutState === "failed"
    || closeoutState === "held"
    || closeoutState === "returned"
    || closeoutState === "skipped"
    || closeoutState === "cancelled"
  ) {
    return closeoutState;
  }
  return "pending";
}

export function countMobileV2ResolvedScannedParcels(
  parcels: ReadonlyArray<MobileV2StopParcel>,
  proofChecklist: ReadonlyArray<MobileV2StopProofCheckpoint>,
): number {
  return parcels.filter((parcel) => resolveMobileV2StopParcelStatus(parcel, proofChecklist, parcels) === "scanned").length;
}
