import "server-only";

import { cache } from "react";
import { createServerClient } from "@masarx/auth/server";
import { createUiServerClient } from "@masarx/api/server";
import type { UiMe, UiReadRegistry } from "@masarx/api";
import { hasCapability, resolveCapabilitySet } from "@masarx/ui";
import { isResourceReadScopeAllowed } from "../../../../../../packages/ui/src/capabilities";
import { readCustomerChangeOptions } from "../../../../../../packages/ui/src/portal-shipment-summary";
import {
  formatUiError,
  getCapabilityDenial,
  isAuthorizationUiError,
} from "../../../../../../packages/ui/src/utils";
import { isTrustedUrl } from "../../../../../../packages/ui/src/url-guard";

type Rows = Record<string, unknown>[];
/** A list next to the shipment: read, refused (say nothing) or failed (say so). */
export type Side<T> = { data: T; failed: boolean };

export type ChangeStatus = {
  request_types: { request_type: string; allowed: boolean; reason?: string }[];
  requests: {
    support_case_id: string;
    request_type: string;
    state: string;
    created_at: string;
    decision_reason?: string;
  }[];
};
export type StaffChange = {
  key: string;
  allowed: boolean;
  reason: "status" | "window" | "routeFrozen" | "other" | null;
};

export type ShipmentCore =
  | { state: "missing" | "denied" | "expired" }
  | { state: "failed"; message: string }
  | {
      state: "ready";
      /** Something next to the shipment did not load, so the page may be missing details. */
      partial: boolean;
      shipment: Record<string, unknown>;
      names: { recipient: string; sender: string; client: string };
      recipient: Record<string, unknown> | null;
      to: Record<string, unknown> | null;
      from: Record<string, unknown> | null;
      changes: ChangeStatus | null;
      staffChanges: StaffChange[];
      trackingBase: string | null;
      fieldLabels: Record<string, string>;
    };

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

/** What a sender may still ask for on this shipment. Only that role has this read; a refusal offers nothing. */
async function readChangeStatus(id: string): Promise<ChangeStatus | null> {
  const { data, error } = await createServerClient({ allowCookieSet: false })
    .schema("api")
    .rpc("shipment_change_request_status_v1", { p_shipment_id: id });
  const answer = data as (Partial<ChangeStatus> & { ok?: boolean }) | null;
  if (error) throw error;
  if (!answer?.ok) return null;
  return {
    request_types: Array.isArray(answer.request_types)
      ? answer.request_types
      : [],
    requests: Array.isArray(answer.requests) ? answer.requests : [],
  };
}

const STAFF_CHANGES = [
  "modify",
  "reschedule",
  "address",
  "cancel",
  "return",
] as const;

async function readStaffChanges(id: string): Promise<StaffChange[]> {
  const options = await readCustomerChangeOptions(id);
  const operations = (options?.operations ?? {}) as Record<
    string,
    { allowed?: boolean; reason?: string } | undefined
  >;
  return STAFF_CHANGES.flatMap((key) => {
    const state = operations[key];
    if (!state) return [];
    const reason =
      state.allowed === true
        ? null
        : state.reason === "shipment_route_frozen"
          ? "routeFrozen"
          : state.reason === "shipment_status_not_allowed"
            ? "status"
            : state.reason === "shipment_delete_window_expired"
              ? "window"
              : "other";
    return [{ key, allowed: state.allowed === true, reason }];
  });
}

/** The public tracking page set for shipment messages. Placeholder hosts are not real addresses. */
async function readTrackingBase(me: UiMe | null): Promise<string | null> {
  const preview = await createUiServerClient().settingsPreview({
    category: "shipment_created_notification_policy",
    scopeType: me?.access_scope?.scope_type,
    scopeId: me?.access_scope?.scope_id ?? me?.org?.id,
  });
  const policy = preview?.value as {
    tracking_link_base_url?: unknown;
    tracking_link_path?: unknown;
  } | null;
  try {
    const url = new URL(
      text(policy?.tracking_link_path) || "/track/",
      text(policy?.tracking_link_base_url),
    );
    const real =
      url.protocol === "https:" &&
      !/(^|\.)(invalid|test|example|localhost)$/i.test(url.hostname);
    return real && isTrustedUrl(url.href) ? url.href : null;
  } catch {
    return null;
  }
}

function labelsOf(
  registry: UiReadRegistry | null,
  locale: string,
): Record<string, string> {
  const columns =
    registry?.resources?.find((entry) => entry.key === "shipments")?.columns ??
    [];
  return Object.fromEntries(
    columns.flatMap((column) => {
      const label = locale.startsWith("ar")
        ? text((column as { label_ar?: unknown }).label_ar)
        : text(column.label);
      return label ? [[column.key, label]] : [];
    }),
  );
}

/** Everything the top of the page needs, read side by side. Only the shipment itself can stop the page. */
export async function readShipment(
  id: string,
  me: UiMe | null,
  locale: string,
): Promise<ShipmentCore> {
  const ui = createUiServerClient();
  const capabilities = resolveCapabilitySet(me?.capabilities ?? []);
  const can = (capability: string) => hasCapability(capabilities, capability);
  let partial = false;
  const quiet = <T>(read: () => Promise<T>): Promise<T | null> =>
    Promise.resolve()
      .then(read)
      .catch((error: unknown) => {
        if (!getCapabilityDenial(error) && !isAuthorizationUiError(error))
          partial = true;
        return null;
      });
  const related = Promise.all([
    quiet(() => ui.listResource("shipment_directory", { id }, 1)),
    can("customer_shipment_changes.request")
      ? quiet(() => readChangeStatus(id))
      : null,
    can("shipments.write") ? quiet(() => readStaffChanges(id)) : null,
    can("settings.read") ? readTrackingBase(me).catch(() => null) : null,
  ]);
  const [shipmentRead, registryRead] = await Promise.allSettled([
    ui.getResource("shipments", id),
    ui.readRegistry(),
  ]);
  const registry =
    registryRead.status === "fulfilled" ? registryRead.value : null;
  const resource = registry?.resources?.find(
    (entry) => entry.key === "shipments",
  );
  if (
    resource &&
    !isResourceReadScopeAllowed(
      resource,
      me?.access_scope?.scope_type,
      me?.access_scope?.scope_id,
      me?.org?.id,
    )
  ) {
    return { state: "denied" };
  }
  if (shipmentRead.status === "rejected") {
    const error: unknown = shipmentRead.reason;
    if (getCapabilityDenial(error)) return { state: "denied" };
    if (isAuthorizationUiError(error)) return { state: "expired" };
    return { state: "failed", message: formatUiError(error, "") };
  }
  const shipment = shipmentRead.value as Record<string, unknown> | null;
  if (!shipment) return { state: "missing" };

  const one = (resourceKey: string, capability: string, value: unknown) =>
    text(value) && can(capability)
      ? quiet(() => ui.getResource(resourceKey, text(value)))
      : null;
  const [
    [directory, changes, staffChanges, trackingBase],
    recipient,
    to,
    from,
  ] = await Promise.all([
    related,
    one("recipients", "recipients.read", shipment.recipient_id),
    one("addresses", "addresses.read", shipment.destination_address_id),
    one("addresses", "addresses.read", shipment.origin_address_id),
  ]);
  const row = directory?.items?.[0] as Record<string, unknown> | undefined;
  return {
    state: "ready",
    partial,
    shipment: { destination_city: row?.destination_city, ...shipment },
    names: {
      recipient:
        text(row?.recipient_label) ||
        text((recipient as Record<string, unknown> | null)?.name),
      sender: text(row?.sender_label),
      client: text(row?.client_label),
    },
    recipient: recipient as Record<string, unknown> | null,
    to: to as Record<string, unknown> | null,
    from: from as Record<string, unknown> | null,
    changes,
    staffChanges: staffChanges ?? [],
    trackingBase,
    fieldLabels: labelsOf(registry, locale),
  };
}

async function side<T>(read: () => Promise<T>, empty: T): Promise<Side<T>> {
  try {
    return { data: (await read()) ?? empty, failed: false };
  } catch (error) {
    // A part this role may not see is left out, not reported as a fault.
    return { data: empty, failed: !getCapabilityDenial(error) };
  }
}

/** Read once per request, though two parts of the page show it. */
export const readHistory = cache((id: string) =>
  side(
    async () =>
      (await createUiServerClient().getShipmentTimeline(id))?.timeline_events ??
      [],
    [],
  ),
);

export const readProof = (id: string) =>
  side(
    async () => (await createUiServerClient().getShipmentPodAssets(id)) ?? [],
    [],
  );

export const readContents = cache(async (id: string) => {
  const ui = createUiServerClient();
  const list = (resource: string) =>
    side(
      async () =>
        (await ui.listResource(resource, { shipment_id: id }, 50))
          .items as Rows,
      [] as Rows,
    );
  const [boxes, references, labels] = await Promise.all([
    list("shipment_boxes"),
    list("shipment_reference_numbers"),
    list("labels"),
  ]);
  return { boxes, references, labels };
});
