import { decodeBase64ToArrayBuffer, normalizeBase64Payload } from "./mobile-base64";

/** Keep proof captures responsive on older devices and usable over 3G. */
export const MOBILE_POD_PHOTO_MAX_BYTES = 1_500_000;
export const MOBILE_POD_SIGNATURE_MAX_BYTES = 400_000;

export type MobilePodCaptureKind = "photo" | "signature";

export interface MobilePodPreparedMedia {
  readonly base64: string;
  readonly mimeType: "image/jpeg" | "image/png";
  readonly extension: "jpg" | "png";
  readonly byteLength: number;
}

/**
 * Camera defaults are deliberately explicit. Native processing applies the
 * sensor orientation before encoding, while `exif: false` keeps location and
 * device metadata out of the durable proof object.
 */
export function mobilePodCameraCaptureOptions(kind: MobilePodCaptureKind): Readonly<Record<string, unknown>> {
  return Object.freeze({
    quality: kind === "photo" ? 0.55 : 1,
    imageType: kind === "photo" ? "jpg" : "png",
    base64: true,
    exif: false,
    skipProcessing: false,
  });
}

function maxBytesFor(kind: MobilePodCaptureKind): number {
  return kind === "photo" ? MOBILE_POD_PHOTO_MAX_BYTES : MOBILE_POD_SIGNATURE_MAX_BYTES;
}

/**
 * Normalize camera output before it enters state or a queue. Data-URI prefixes
 * and whitespace are removed, and an oversized payload fails before any
 * network request. Camera output is already JPEG/PNG encoded, so this boundary
 * never stores an EXIF-bearing source URI as the proof bytes.
 */
export function prepareMobilePodMedia(input: {
  readonly kind: MobilePodCaptureKind;
  readonly base64: string;
  readonly mimeType?: string | null;
}): MobilePodPreparedMedia {
  const normalized = normalizeBase64Payload(input.base64);
  if (normalized.length === 0) throw new Error("pod_media_empty");
  const bytes = decodeBase64ToArrayBuffer(normalized);
  const byteLength = bytes.byteLength;
  if (byteLength <= 0) throw new Error("pod_media_empty");
  if (byteLength > maxBytesFor(input.kind)) throw new Error("pod_media_too_large");

  const isSignature = input.kind === "signature";
  return {
    base64: normalized,
    mimeType: isSignature ? "image/png" : "image/jpeg",
    extension: isSignature ? "png" : "jpg",
    byteLength,
  };
}
