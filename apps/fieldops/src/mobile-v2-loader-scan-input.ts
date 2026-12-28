import type { MobileV2LoaderScanEntry } from "./mobile-v2-loader-scan-screen";
import type { MobileV2LoaderScanMode } from "./mobile-v2-loader-policy";

export type MobileV2LoaderBarcodeScanDraft =
  | { readonly kind: "empty" }
  | { readonly kind: "duplicate"; readonly code: string }
  | { readonly kind: "entry"; readonly entry: MobileV2LoaderScanEntry };

export type MobileV2LoaderScanIndex = ReadonlySet<string>;

export function normalizeMobileV2LoaderBarcodeInput(value: string): string {
  return value.replace(/[\r\n\t]+/g, "").trim().toUpperCase();
}

/** Builds the in-memory duplicate index once per rendered scan list. */
export function createMobileV2LoaderScanIndex(
  scans: ReadonlyArray<Pick<MobileV2LoaderScanEntry, "code">>,
): MobileV2LoaderScanIndex {
  return new Set(scans.map((scan) => normalizeMobileV2LoaderBarcodeInput(scan.code)).filter(Boolean));
}

export function createMobileV2LoaderBarcodeScanEntry(input: {
  readonly barcode: string;
  readonly existingScans: ReadonlyArray<MobileV2LoaderScanEntry>;
  readonly action: string;
  readonly mode: MobileV2LoaderScanMode;
  readonly scanIndex?: MobileV2LoaderScanIndex;
  readonly id?: string;
  /** The shown clock time, formatted by the caller in the organization zone. */
  readonly time: string;
}): MobileV2LoaderBarcodeScanDraft {
  const code = normalizeMobileV2LoaderBarcodeInput(input.barcode);
  if (code.length === 0) return { kind: "empty" };

  const duplicate = input.scanIndex?.has(code) ?? input.existingScans.some(
    (scan) => normalizeMobileV2LoaderBarcodeInput(scan.code) === code,
  );
  if (duplicate) return { kind: "duplicate", code };

  return {
    kind: "entry",
    entry: {
      id: input.id ?? `ls-barcode-${Date.now()}`,
      code,
      action: input.action,
      mode: input.mode,
      status: "ok",
      time: input.time,
    },
  };
}
