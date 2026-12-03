import type {
  MobileV2StopParcel,
  MobileV2StopProofCheckpoint,
} from "./mobile-v2-stop-screen";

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

/**
 * #1718: the parcel a one-parcel stop action (such as Damage hold) acts on.
 * A lone parcel is taken as is; among several, only the driver's selection
 * counts, so the action never guesses which parcel is meant.
 */
export function resolveMobileV2StopParcelChoice(
  parcels: ReadonlyArray<MobileV2StopParcel>,
  selectedParcelId: string | null,
): MobileV2StopParcelChoice {
  if (parcels.length === 1) return { kind: "parcel", parcel: parcels[0]! };
  if (parcels.length === 0) return { kind: "none" };
  const selected = parcels.find((parcel) => parcel.id === selectedParcelId);
  return selected === undefined ? { kind: "pick" } : { kind: "parcel", parcel: selected };
}

export function countMobileV2ResolvedScannedParcels(
  parcels: ReadonlyArray<MobileV2StopParcel>,
  proofChecklist: ReadonlyArray<MobileV2StopProofCheckpoint>,
): number {
  return parcels.filter((parcel) => resolveMobileV2StopParcelStatus(parcel, proofChecklist, parcels) === "scanned").length;
}
