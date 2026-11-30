import {
  decodeBase64ToArrayBuffer,
  normalizeBase64Payload,
} from "../../apps/fieldops/src/mobile-base64";
import { buildMobileV2PodArtifactBytes } from "../../apps/fieldops/src/mobile-v2-pod-artifacts";

function decodeBytes(buffer: ArrayBuffer) {
  return new TextDecoder().decode(new Uint8Array(buffer));
}

test("normalizeBase64Payload strips data-uri prefixes and restores missing padding", () => {
  expect(normalizeBase64Payload("data:image/jpeg;base64,SGVsbG8")).toBe("SGVsbG8=");
});

test("normalizeBase64Payload converts url-safe alphabet to standard base64", () => {
  expect(normalizeBase64Payload("ab-c_d")).toBe("ab+c/d==");
});

test("decodeBase64ToArrayBuffer accepts data-uri encoded payloads", () => {
  const decoded = decodeBase64ToArrayBuffer("data:image/jpeg;base64,SGVsbG8=");
  expect(decodeBytes(decoded)).toBe("Hello");
});

test("V2 proof capture prepares the same JPEG bytes from web and native camera payloads", () => {
  const base64 = "/9j/2Q==";
  const webBytes = buildMobileV2PodArtifactBytes({ base64: `data:image/jpeg;base64,${base64}` });
  const nativeBytes = buildMobileV2PodArtifactBytes({ base64 });

  expect(new Uint8Array(webBytes)).toEqual(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9));
  expect(new Uint8Array(nativeBytes)).toEqual(new Uint8Array(webBytes));
});
