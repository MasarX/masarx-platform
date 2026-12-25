// Device attestation for the mobile ingest RPCs that the tenant's
// mobile_attestation_policy enforces. One lifecycle for both shells: the
// older screens (App.tsx) and the V2 shell (mobile-v2-rpc-hooks callRpc).
// The server re-checks every envelope (assert_mobile_attestation_for_ingest_v1).

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  attestIosKeyAsync,
  generateIosAssertionAsync,
  generateIosAttestationKeyAsync,
  isExpoAppIntegrityAvailable,
  isIosAppIntegritySupported,
  prepareAndroidIntegrityTokenProviderAsync,
  requestAndroidIntegrityCheckAsync,
} from "./mobile-app-integrity";
import {
  normalizeMobileAttestationPolicy,
  shouldEnforceAttestationForRpc,
  type MobileAttestationPolicy,
} from "./mobile-attestation-policy";

export const MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY = "fieldops_attestation_key_id_v1";

export type MobileAttestationEnvelope = {
  provider: "android_play_integrity" | "ios_app_attest";
  challenge_id: string;
  challenge: string;
  generated_at: string;
  integrity_token?: string;
  key_id?: string;
  assertion?: string;
  attestation?: string;
};

export type MobileAttestationEnvelopeInput = {
  rpcName: string;
  deviceId?: string | null;
  resourceId?: string | null;
  source?: string | null;
};

export type MobileAttestationEnvelopeContext = {
  client: Pick<SupabaseClient<any, any, any, any, any>, "rpc" | "functions">;
  policy: MobileAttestationPolicy;
  online: boolean;
  platform: string;
  isDevice: boolean;
  fallbackResourceId: string | null;
};

type KeyStorage = {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
};

export type MobileAttestationEnvelopeBuilder = (
  ctx: MobileAttestationEnvelopeContext,
  input: MobileAttestationEnvelopeInput,
) => Promise<MobileAttestationEnvelope | null>;

/** Returns null when the policy does not cover the RPC; throws in enforce mode when it cannot attest. */
export function createMobileAttestationEnvelopeBuilder(storage: KeyStorage): MobileAttestationEnvelopeBuilder {
  let iosKeyId: string | null = null;
  let androidPreparedFor: string | null = null;

  const getOrCreateIosAttestationKeyId = async () => {
    if (iosKeyId) return iosKeyId;

    const stored = await storage.getItem(MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY);
    if (stored && stored.trim()) {
      iosKeyId = stored.trim();
      return stored.trim();
    }

    const next = await generateIosAttestationKeyAsync();
    await storage.setItem(MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY, next);
    iosKeyId = next;
    return next;
  };

  return async (ctx, input) => {
    const policy = ctx.policy;
    const rpcName = input.rpcName.trim().toLowerCase();
    if (!rpcName) return null;
    if (!shouldEnforceAttestationForRpc(policy, rpcName)) return null;
    if (input.source === "mobile_background" && policy.allowBackgroundWithoutAttestation) {
      return null;
    }

    if (!ctx.online) {
      if (policy.mode === "enforce") {
        throw new Error("Attestation requires an online connection.");
      }
      return null;
    }
    if (ctx.platform === "web" || !ctx.isDevice) {
      if (policy.mode === "enforce") {
        throw new Error("Attestation requires a native device build.");
      }
      return null;
    }
    if (!isExpoAppIntegrityAvailable()) {
      if (policy.mode === "enforce") {
        throw new Error("Attestation requires a development build with Expo App Integrity enabled.");
      }
      return null;
    }

    try {
      const verifyAndroid = ctx.platform === "android" && policy.mode === "enforce" &&
        policy.androidVerificationConfigured;
      const challengeInput = {
        rpc_name: rpcName,
        device_id: input.deviceId ?? null,
        resource_id: verifyAndroid && rpcName === "register_user_device_v1"
          ? null
          : input.resourceId ?? ctx.fallbackResourceId ?? null,
        metadata: {
          app: "fieldops",
          platform: ctx.platform,
          source: input.source ?? "mobile",
        },
      };

      const { data, error } = await ctx.client.rpc("issue_mobile_attestation_challenge_v1", {
        p_input: challengeInput,
      });
      if (error) throw error;
      const row = Array.isArray(data) ? data[0] : data;
      const challengeId = row && row.challenge_id != null ? String(row.challenge_id).trim() : "";
      const challenge = row && typeof row.challenge === "string" ? row.challenge.trim() : "";
      if (!challengeId || !challenge) {
        throw new Error("Attestation challenge was not returned by the server.");
      }

      const generatedAt = new Date().toISOString();
      if (ctx.platform === "android") {
        const cloudProjectNumber = String(policy.androidCloudProjectNumber ?? "").trim();
        if (!/^\d+$/.test(cloudProjectNumber) || /^0+$/.test(cloudProjectNumber)) {
          if (policy.mode === "enforce") {
            throw new Error("Attestation policy requires android_cloud_project_number.");
          }
          return null;
        }
        if (androidPreparedFor !== cloudProjectNumber) {
          await prepareAndroidIntegrityTokenProviderAsync(cloudProjectNumber);
          androidPreparedFor = cloudProjectNumber;
        }
        let requestHash = challenge;
        if (verifyAndroid) {
          const { CryptoDigestAlgorithm, digestStringAsync } = await import("expo-crypto");
          requestHash = await digestStringAsync(CryptoDigestAlgorithm.SHA256, challenge);
        }
        const integrityToken = await requestAndroidIntegrityCheckAsync(requestHash);
        if (verifyAndroid) {
          const result = await ctx.client.functions.invoke<{ verified: boolean }>("fieldops-android-integrity-submit", {
            body: { challenge_id: challengeId, challenge, integrity_token: integrityToken },
          });
          if (result.error || result.data?.verified !== true) {
            throw new Error("Android device attestation failed. Retry while online.");
          }
        }
        return {
          provider: "android_play_integrity",
          challenge_id: challengeId,
          challenge,
          generated_at: generatedAt,
          ...(!verifyAndroid ? { integrity_token: integrityToken } : {}),
        };
      }

      if (ctx.platform === "ios") {
        if (!isIosAppIntegritySupported()) {
          if (policy.mode === "enforce") {
            throw new Error("App Attest is not supported on this iOS device.");
          }
          return null;
        }
        const keyId = await getOrCreateIosAttestationKeyId();
        let assertion = "";
        let attestation: string | undefined;
        try {
          assertion = await generateIosAssertionAsync(keyId, challenge);
        } catch {
          attestation = await attestIosKeyAsync(keyId, challenge);
          assertion = await generateIosAssertionAsync(keyId, challenge);
        }
        return {
          provider: "ios_app_attest",
          challenge_id: challengeId,
          challenge,
          generated_at: generatedAt,
          key_id: keyId,
          assertion,
          ...(attestation ? { attestation } : {}),
        };
      }

      if (policy.mode === "enforce") {
        throw new Error("Attestation policy is enabled for an unsupported platform.");
      }
      return null;
    } catch (error) {
      if (policy.mode === "enforce") {
        throw error;
      }
      return null;
    }
  };
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Puts a fresh envelope at `<payload>.metadata.attestation`, where the ingest
 * trigger reads it, for an RPC whose params carry one JSON payload object
 * (p_device, p_scan, p_ping, p_input). Returns `params` itself when no
 * envelope is needed, so writes are unchanged while the policy is off.
 */
export async function attachMobileAttestation(
  rpcName: string,
  params: Record<string, unknown>,
  build: (input: MobileAttestationEnvelopeInput) => Promise<MobileAttestationEnvelope | null>,
): Promise<Record<string, unknown>> {
  const payloadKeys = Object.keys(params).filter((key) => asObject(params[key]) !== null);
  const payloadKey = payloadKeys.length === 1 ? payloadKeys[0] : null;
  const payload = payloadKey === null ? null : asObject(params[payloadKey]);
  const metadata = asObject(payload?.metadata) ?? {};
  const envelope = await build({
    rpcName,
    deviceId: readText(payload?.device_id),
    resourceId: readText(payload?.resource_id),
    source: metadata.source === "mobile_background" ? "mobile_background" : "mobile",
  });
  if (envelope === null) return params;
  if (payloadKey === null || payload === null) {
    throw new Error(`Attestation cannot be attached to ${rpcName}.`);
  }
  return { ...params, [payloadKey]: { ...payload, metadata: { ...metadata, attestation: envelope } } };
}

export type MobileAttestRpcDeps = {
  client: MobileAttestationEnvelopeContext["client"];
  storage: KeyStorage;
  /** The resolve_mobile_attestation_policy row (or null). Errors propagate, so the write is not sent unattested. */
  readPolicyRow: () => Promise<unknown>;
  readOnline: () => Promise<boolean>;
  platform: string;
  isDevice: boolean;
  fallbackResourceId: string | null;
};

/** RPCs that write through a covered one: the server checks their envelope under that RPC's name. */
const ATTESTED_AS: Readonly<Record<string, string>> = { receive_fieldops_piece_v1: "record_scan_event_v1" };

/**
 * The V2 shell's attestation step: reads the policy, and only for an RPC in
 * its enforce_rpcs builds a fresh envelope at send time (challenges are
 * single-use, so queued args never carry one).
 */
export function createMobileAttestRpc(
  deps: MobileAttestRpcDeps,
): (rpc: string, params: Record<string, unknown>) => Promise<Record<string, unknown>> {
  const build = createMobileAttestationEnvelopeBuilder(deps.storage);
  return async (calledRpc, params) => {
    const rpc = ATTESTED_AS[calledRpc] ?? calledRpc;
    const row = asObject(await deps.readPolicyRow());
    const policy = normalizeMobileAttestationPolicy(row?.value ?? null);
    if (!shouldEnforceAttestationForRpc(policy, rpc)) return params;
    const online = await deps.readOnline();
    return attachMobileAttestation(rpc, params, (input) =>
      build(
        {
          client: deps.client,
          policy,
          online,
          platform: deps.platform,
          isDevice: deps.isDevice,
          fallbackResourceId: deps.fallbackResourceId,
        },
        input,
      ),
    );
  };
}
