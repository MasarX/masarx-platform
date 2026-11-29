import type { MobilePlatform } from "./mobile-shell-policy";

export type MobileScanInputMode = "camera" | "scanner";
// #602: what a recorded scan says it came from. Manual entry is gated by the
// scan policy's `manual_entry` block, never by `scan_input_modes`.
export type MobileScanEntryMode = MobileScanInputMode | "manual_entry";

export function normalizeScanBarcode(value: string): string {
  // Scanner prefixes and suffixes are transport framing. Keep separators inside the barcode.
  return value.replace(/^[\u0000-\u001f\u007f\s]+|[\u0000-\u001f\u007f\s]+$/gu, "");
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

// Symbologies the camera decodes for parcel labels; shared by every scan screen.
export const MOBILE_SCAN_CAMERA_BARCODE_TYPES: Array<"qr" | "code128" | "ean13" | "ean8" | "upc_a" | "upc_e"> = ["qr", "code128", "ean13", "ean8", "upc_a", "upc_e"];

export function readAcceptedScanTypes(policyValue: unknown): string[] {
  const types = asRecord(policyValue).accepted_scan_types;
  return Array.isArray(types) ? types.map((value) => String(value)) : [];
}

export function defaultScanInputModeForPlatform(
  platform: MobilePlatform
): MobileScanInputMode {
  return platform === "scanner" ? "scanner" : "camera";
}

export function defaultScanInputModesForPlatform(
  platform: MobilePlatform
): MobileScanInputMode[] {
  if (platform === "scanner") return ["scanner"];
  return ["camera", "scanner"];
}

export function resolveAllowedScanInputModes(params: {
  policyValue: unknown;
  platform: MobilePlatform;
}): MobileScanInputMode[] {
  const value = asRecord(params.policyValue);
  const modes = value.scan_input_modes;
  if (!Array.isArray(modes) || modes.length === 0 ||
      modes.some((mode) => mode !== "camera" && mode !== "scanner") ||
      new Set(modes).size !== modes.length) return [];
  const platformModes = defaultScanInputModesForPlatform(params.platform);
  return (modes as MobileScanInputMode[]).filter((mode) => platformModes.includes(mode));
}

export function resolveEffectiveScanInputMode(params: {
  storedMode: unknown;
  platform: MobilePlatform;
  allowedModes: MobileScanInputMode[];
}): MobileScanInputMode | null {
  const allowedModes = params.allowedModes;
  if (!allowedModes.length) return null;
  const storedMode = typeof params.storedMode === "string" ? params.storedMode : "";
  if ((storedMode === "camera" || storedMode === "scanner") &&
      allowedModes.includes(storedMode)) return storedMode;
  const fallback = defaultScanInputModeForPlatform(params.platform);
  if (allowedModes.includes(fallback)) return fallback;
  return allowedModes[0];
}
