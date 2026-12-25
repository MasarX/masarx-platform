"use server";

import { createUiServerClient } from "@masarx/api/server";
import { normalizeUiScope } from "@masarx/api";
import { formatUiError } from "../../../../../packages/ui/src/utils";
import {
  isUuid,
  readStart,
  type RequestResult,
} from "../../settings/_parts/request";

/** Sends an access change for approval. Nothing changes until someone approves it. */
export async function submitPolicyChange(
  _previous: RequestResult,
  form: FormData,
): Promise<RequestResult> {
  const scopeType = String(form.get("scope_type") ?? "")
    .trim()
    .toLowerCase();
  const scopeId = String(form.get("scope_id") ?? "").trim();
  const raw = String(form.get("policy_json") ?? "").trim();
  const reason = String(form.get("change_reason") ?? "").trim();
  if (!raw) return { status: "error", code: "missing" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { status: "error", code: "badCode" };
  }
  if (scopeId && !isUuid(scopeId)) return { status: "error", code: "badScope" };
  const start = readStart(form.get("effective_from"));
  if (!start.ok) return { status: "error", code: "badDate" };

  const ui = createUiServerClient();
  try {
    // Anyone below the platform may only change the access of the place they work in.
    const me = await ui.me();
    const own = normalizeUiScope({
      scopeType: me?.access_scope?.scope_type ?? null,
      scopeId: me?.access_scope?.scope_id ?? null,
    });
    if (
      own.scopeType &&
      own.scopeType !== "global" &&
      (scopeType !== own.scopeType || scopeId !== (own.scopeId ?? ""))
    ) {
      return { status: "error", code: "badScope" };
    }
    const result = await ui.requestAccessPolicyChange({
      scopeType: scopeType || undefined,
      scopeId: scopeId || undefined,
      value,
      changeReason: reason || undefined,
      effectiveFrom: start.at,
    });
    return {
      status: "success",
      versionId: result.settings_version_id,
      eventId: result.domain_event_id,
    };
  } catch (error) {
    return {
      status: "error",
      code: "failed",
      detail: formatUiError(error, "").trim() || null,
    };
  }
}
