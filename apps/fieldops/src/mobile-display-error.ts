import { redactOutboxErrorText } from "@masarx/mobile-core";

// Supabase can return parsed PostgREST errors as plain objects. RPC wrappers also throw Error instances.
export function readRpcErrorFields(error: unknown): {
  code: string | undefined;
  message: string | undefined;
} {
  if (error === null || typeof error !== "object") {
    return { code: undefined, message: undefined };
  }
  const { code, message } = error as { code?: unknown; message?: unknown };
  return {
    code: typeof code === "string" ? code : undefined,
    message: typeof message === "string" ? message : undefined,
  };
}

function readErrorPart(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return typeof value === "string" ? value.trim() : "";
}

// Keep the original text available for internal error classification.
export function readRawErrorText(error: unknown): string {
  if (!error) return "Unknown error";
  if (typeof error === "string") return error.trim() || "Unknown error";
  if (error instanceof Error) return error.message || "Unknown error";
  if (typeof error === "object") {
    const record = error as Record<string, unknown>;
    const parts = [record.message, record.details, record.hint].map(readErrorPart).filter(Boolean);
    const code = readErrorPart(record.code);
    if (parts.length) {
      return code ? `[${code}] ${parts.join(" - ")}` : parts.join(" - ");
    }
    try {
      return JSON.stringify(record) ?? String(record);
    } catch {
      return String(record);
    }
  }
  return String(error);
}

export function redactDisplayErrorText(
  message: string | undefined,
  fallback = "Unable to complete this action. Try again.",
): string {
  if (message === undefined) return fallback;
  const redacted = redactOutboxErrorText(message);
  return redacted.startsWith("[REDACTED: message withheld]") ? fallback : redacted;
}

export function formatUnknownError(error: unknown, fallback?: string): string {
  return redactDisplayErrorText(readRawErrorText(error), fallback);
}

export function formatMobileV2UserError(
  error: unknown,
  fallback: string,
): string {
  const { message = "" } = readRpcErrorFields(error);
  const lower = message.toLowerCase();
  if (
    message.trim().length === 0 ||
    lower.includes("backend") ||
    lower.includes("rpc") ||
    lower.includes("readback") ||
    lower.includes("executor") ||
    lower.includes("debug") ||
    lower.includes("trace") ||
    lower.includes("diagnostic")
  ) {
    return fallback;
  }
  return redactDisplayErrorText(message, fallback);
}
