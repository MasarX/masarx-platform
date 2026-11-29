import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createMobileAttestationEnvelopeBuilder } from "../../../apps/fieldops/src/mobile-attestation-envelope";
import { normalizeMobileAttestationPolicy } from "../../../apps/fieldops/src/mobile-attestation-policy";
import { requestAndroidIntegrityCheckAsync } from "../../../apps/fieldops/src/mobile-app-integrity";

jest.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  digestStringAsync: async (_algorithm: string, challenge: string) =>
    jest.requireActual("node:crypto").createHash("sha256").update(challenge).digest("hex"),
}), { virtual: true });

jest.mock("../../../apps/fieldops/src/mobile-app-integrity", () => ({
  isExpoAppIntegrityAvailable: () => true,
  prepareAndroidIntegrityTokenProviderAsync: async () => undefined,
  requestAndroidIntegrityCheckAsync: jest.fn(),
}));

test.each([true, false])("Android enforcement requires a verified receipt before returning an envelope (%s)", async (verified) => {
  const challenge = randomBytes(32).toString("hex");
  const id = randomUUID();
  const token = randomBytes(32).toString("base64url");
  jest.mocked(requestAndroidIntegrityCheckAsync).mockResolvedValueOnce(token);
  const rpc = jest.fn().mockResolvedValue({ data: [{ challenge_id: id, challenge }], error: null });
  const invoke = jest.fn().mockResolvedValue({ data: { verified }, error: null });
  const build = createMobileAttestationEnvelopeBuilder({
    getItem: async () => null,
    setItem: async () => undefined,
  });
  const result = build({
    client: { rpc, functions: { invoke } } as unknown as SupabaseClient,
    policy: normalizeMobileAttestationPolicy({
      enabled: true,
      mode: "enforce",
      android_cloud_project_number: "123",
      android_play_integrity: { package_name: "example.fieldops.test" },
    }),
    online: true,
    platform: "android",
    isDevice: true,
    fallbackResourceId: null,
  }, { rpcName: "register_user_device_v1" });
  if (verified) {
    await expect(result).resolves.toMatchObject({ challenge_id: id, challenge, provider: "android_play_integrity" });
    expect(await result).not.toHaveProperty("integrity_token");
  } else {
    await expect(result).rejects.toThrow("Android device attestation failed");
  }
  expect(requestAndroidIntegrityCheckAsync).toHaveBeenCalledWith(createHash("sha256").update(challenge).digest("hex"));
  expect(invoke).toHaveBeenCalledWith("fieldops-android-integrity-submit", {
    body: { challenge_id: id, challenge, integrity_token: token },
  });
});
