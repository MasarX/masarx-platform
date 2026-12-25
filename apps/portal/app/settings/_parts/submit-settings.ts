"use server";

import { createUiServerClient } from "@masarx/api/server";
import { normalizeUiScopeType } from "@masarx/api";
import {
  formatUiError,
  isSchemaCacheFunctionUnavailableError,
} from "../../../../../packages/ui/src/utils";
import { isUuid, readStart, type RequestResult } from "./request";

type Ui = ReturnType<typeof createUiServerClient>;

/**
 * The printing service's address and key. The current values are read here, on the server, and never sent to the
 * browser; the read also checks again that this person may change this organization.
 */
async function providerValue(ui: Ui, scopeId: string, form: FormData) {
  const address = String(form.get("invoke_url") ?? "").trim();
  const key = String(form.get("invoke_secret") ?? "");
  if (!address && !key.trim()) throw new Error("empty provider change");
  if (address) {
    const url = new URL(address);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("invalid provider input");
  }
  // "Not set up yet" is a valid answer: it is how the first setup starts.
  await ui.labelRendererReadiness(scopeId);
  const value = (
    await ui.settingsPreview({
      category: "label_provider",
      scopeType: "tenant",
      scopeId,
    })
  ).value as Record<string, unknown> | null;
  const providers = value?.providers;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !Array.isArray(providers) ||
    !providers[0] ||
    typeof providers[0] !== "object" ||
    Array.isArray(providers[0])
  ) {
    throw new Error("missing provider baseline");
  }
  return {
    ...value,
    providers: [
      {
        ...providers[0],
        ...(address ? { invoke_url: address } : {}),
        ...(key.trim() ? { invoke_secret: key } : {}),
      },
      ...providers.slice(1),
    ],
  };
}

/** Sends a settings change for approval. Nothing changes until someone approves it. */
export async function submitSettingsChange(
  _previous: RequestResult,
  form: FormData,
): Promise<RequestResult> {
  const category = String(form.get("category") ?? "").trim();
  const scopeType =
    normalizeUiScopeType(String(form.get("scope_type") ?? "")) ?? "";
  const scopeId =
    scopeType === "global" ? "" : String(form.get("scope_id") ?? "").trim();
  const reason = String(form.get("change_reason") ?? "").trim();
  const raw = String(form.get("settings_json") ?? "").trim();
  const provider = category === "label_provider";
  if (!category || !scopeType || (!provider && !raw))
    return { status: "error", code: "missing" };
  if (scopeId && !isUuid(scopeId)) return { status: "error", code: "badScope" };
  let value: unknown = null;
  if (!provider) {
    try {
      value = JSON.parse(raw);
    } catch {
      return { status: "error", code: "badCode" };
    }
    if (value === null) return { status: "error", code: "badCode" };
  }
  const start = readStart(form.get("effective_from"));
  if (!start.ok) return { status: "error", code: "badDate" };

  const ui = createUiServerClient();
  try {
    if (provider) {
      if (scopeType !== "tenant" || !isUuid(scopeId))
        return { status: "error", code: "badScope" };
      value = await providerValue(ui, scopeId, form);
    }
    const result = await ui.requestSettingsChange({
      category,
      scopeType,
      scopeId: scopeId || null,
      value,
      changeReason: reason || null,
      effectiveFrom: start.at,
    });
    return {
      status: "success",
      versionId: result.settings_version_id,
      eventId: result.domain_event_id,
    };
  } catch (error) {
    // Errors about the printing service can repeat its key, so only the plain sentence is shown.
    if (provider) return { status: "error", code: "failed" };
    if (
      isSchemaCacheFunctionUnavailableError(error, "request_settings_change_v1")
    )
      return { status: "error", code: "starting" };
    return {
      status: "error",
      code: "failed",
      detail: formatUiError(error, "").trim() || null,
    };
  }
}
