import {
  MOBILE_POD_PHOTO_MAX_BYTES,
  MOBILE_POD_SIGNATURE_MAX_BYTES,
  mobilePodCameraCaptureOptions,
  prepareMobilePodMedia,
} from "../../../apps/fieldops/src/mobile-pod-media";

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

test("camera capture options process orientation and exclude EXIF", () => {
  expect(mobilePodCameraCaptureOptions("photo")).toMatchObject({
    quality: 0.55,
    imageType: "jpg",
    base64: true,
    exif: false,
    skipProcessing: false,
  });
});

test("prepares a data URI without retaining its prefix", () => {
  const result = prepareMobilePodMedia({
    kind: "photo",
    base64: `data:image/jpeg;base64,${base64(new Uint8Array([1, 2, 3]))}`,
    mimeType: "image/jpeg",
  });
  expect(result).toMatchObject({ mimeType: "image/jpeg", extension: "jpg", byteLength: 3 });
  expect(result.base64).toBe(base64(new Uint8Array([1, 2, 3])));
});

test.each([
  ["photo", MOBILE_POD_PHOTO_MAX_BYTES],
  ["signature", MOBILE_POD_SIGNATURE_MAX_BYTES],
] as const)("rejects %s media over the bounded compression budget", (kind, limit) => {
  const bytes = new Uint8Array(limit + 1);
  expect(() => prepareMobilePodMedia({ kind, base64: base64(bytes) })).toThrow("pod_media_too_large");
});
