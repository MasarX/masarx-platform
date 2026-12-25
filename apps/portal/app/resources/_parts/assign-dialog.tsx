"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, Modal, ModalContent, ModalTitle, useToast } from "@masarx/ui/client";
import { ActionButton, Field, fieldClasses, Notice } from "../../_kit";
import { usePortal, type Row } from "../../_kit/client";
import { record, text } from "./resource-spec";

type Option = { value: string; label: string };
type Options = Record<"drivers" | "vehicles" | "partners" | "branches", Option[]>;

const OTHER = "other";
const ENDED = new Set(["completed", "canceled", "cancelled"]);

/** A partner picked from the list, or one typed by name for a pickup run. */
type Partner = { value: string | null; label: string; boxes?: number | null };

/** The person or partner a pickup run already belongs to; handing it to a partner then needs a reason. */
export const pickupOwned = (row: Row | undefined) => ["internal_driver", "partner"].includes(text(record(row?.pickup_assignment).assignment_mode));

/** A driver goes on one open route, or on some stops of one open route. */
export function canAssign(resourceKey: string, rows: Row[], can: (capability: string) => boolean) {
  // The driver, vehicle and partner choices come from a read that needs fleet.write.
  if ((resourceKey !== "pickup_waves" && !can("routes.write")) || !can("fleet.write") || !rows.length) return false;
  if (resourceKey === "pickup_waves") return rows.length === 1 && !ENDED.has(text(rows[0]!.status));
  if (resourceKey === "routes") return rows.length === 1 && !ENDED.has(text(rows[0]!.status));
  if (resourceKey !== "route_stops") return false;
  return rows.every((row) => row.route_run_id === rows[0]!.route_run_id && !ENDED.has(text(row.route_run_status)));
}

export function assignmentCall(resourceKey: string, rows: Row[], values: { who: string; driver: string; vehicle: string; partner: Partner | null; notes: string }, idempotencyKey: string) {
  const ids = rows.map((row) => String(row.id));
  const stops = resourceKey === "route_stops";
  const ours = values.who === "driver";
  if (resourceKey === "pickup_waves") {
    return {
      rpc: "assign_pickup_wave_v1",
      args: {
        p_input: {
          route_run_id: rows[0]?.route_run_id ?? null,
          organization_id: rows[0]?.organization_id ?? null,
          ...(ours
            ? { driver_user_id: values.driver, vehicle_id: values.vehicle || null }
            : {
                partner: {
                  ...(values.partner?.value ? { partner_id: values.partner.value } : {}),
                  partner_name: values.partner?.label ?? null,
                  ...(values.partner?.boxes ? { capacity_boxes: values.partner.boxes } : {}),
                },
              }),
          reassignment_reason: values.notes.trim() || null,
          idempotency_key: idempotencyKey,
          metadata: { source: `portal.operations.pickups.waves.assign.${ours ? "internal" : "partner"}` },
        },
      },
    };
  }
  return {
    rpc: stops ? "ui_execute_route_stop_reassign_v1" : "ui_execute_route_run_assign_v1",
    args: {
      p_action_key: stops ? "route_stops.reassign" : rows[0]?.driver_user_id ? "routes.reassign" : "routes.assign",
      p_resource_key: resourceKey,
      p_selection_ids: ids,
      p_selection_id: ids.length === 1 ? ids[0] : null,
      p_selection_count: ids.length,
      p_params: {
        organization_id: rows[0]?.organization_id ?? null,
        ...(ours
          ? { driver_user_id: values.driver, vehicle_id: values.vehicle || null }
          : { partner_id: values.partner?.value ?? null, partner_name: values.partner?.label ?? null }),
        notes: values.notes.trim() || null,
        idempotency_key: idempotencyKey,
        metadata: { source: "portal.operations.routes" },
      },
    },
  };
}

export function AssignDialog({ resourceKey, rows, onClose, onDone }: { resourceKey: string; rows: Row[]; onClose: () => void; onDone: () => Promise<void> }) {
  const t = useTranslations("portal.operations.assign");
  const kit = useTranslations("portal.kit.list");
  const { organization } = usePortal();
  const { toast } = useToast();
  const organizationId = text(rows[0]?.organization_id) || organization?.id || "";
  const [who, setWho] = React.useState("driver");
  const pickup = resourceKey === "pickup_waves";
  const [driver, setDriver] = React.useState(resourceKey !== "route_stops" ? text(rows[0]?.driver_user_id) : "");
  const [vehicle, setVehicle] = React.useState(resourceKey !== "route_stops" ? text(rows[0]?.vehicle_id) : "");
  const [partner, setPartner] = React.useState("");
  const [other, setOther] = React.useState({ name: "", boxes: "" });
  const [notes, setNotes] = React.useState("");
  const [missing, setMissing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  // One key for this form: pressing twice, or again after a lost answer, never assigns twice.
  const [key, setKey] = React.useState(() => crypto.randomUUID());
  const options = useQuery({
    queryKey: ["portal-assign-options", organizationId],
    queryFn: () => createUiClient().rpc<Options>("pickup_assignment_options_v1", { p_organization_id: organizationId, p_limit: 250 }),
  });
  const change = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setMissing(false);
    setKey(crypto.randomUUID());
  };

  // The server asks why when a run changes hands to a partner.
  const needsReason = pickup && who === "partner" && pickupOwned(rows[0]);
  const listed = options.data?.partners.find((entry) => entry.value === partner) ?? null;
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!(who === "driver" ? driver : partner === OTHER ? other.name.trim() : partner) || (needsReason && !notes.trim())) return setMissing(true);
    setSaving(true);
    setError(null);
    const call = assignmentCall(resourceKey, rows, { who, driver, vehicle, notes, partner: partner === OTHER ? { value: null, label: other.name.trim(), boxes: Number(other.boxes) || null } : listed }, key);
    try {
      await createUiClient().rpc(call.rpc, call.args);
      toast({ tone: "success", title: t("done") });
      onClose();
      await onDone();
    } catch (cause) {
      setError(formatUiError(cause, t("failed")));
    } finally {
      setSaving(false);
    }
  };
  const select = (id: string, value: string, set: (value: string) => void, list: Option[] | undefined, none: string) => (
    <select id={id} className={fieldClasses} value={value} onChange={(event) => change(set)(event.target.value)}>
      <option value="">{none}</option>
      {(list ?? []).map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}
    </select>
  );

  return (
    <Modal open onOpenChange={(open: boolean) => (open || saving ? undefined : onClose())}>
      <ModalContent aria-describedby={undefined} className="text-sm text-ui-ink" data-testid="portal-assign-dialog">
        <ModalTitle>{t(resourceKey === "route_stops" ? "stopsTitle" : "title", { count: rows.length })}</ModalTitle>
        <form className="mt-4 flex flex-col gap-4" onSubmit={submit} noValidate>
          {options.error ? (
            <Notice tone="danger" role="alert" actions={<ActionButton size="sm" onClick={() => void options.refetch()}>{kit("retry")}</ActionButton>}>
              {formatUiError(options.error, t("optionsFailed"))}
            </Notice>
          ) : null}
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 font-medium">{t("who")}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {(["driver", "partner"] as const).map((value) => (
                <label key={value} className="flex min-h-[44px] items-center gap-2 rounded-[var(--ui-radius-control)] border border-ui-border-field px-3 has-[:checked]:border-ui-accent has-[:checked]:bg-ui-accent-soft">
                  <input type="radio" name="who" value={value} checked={who === value} onChange={() => change(setWho)(value)} className="h-4 w-4 accent-[rgb(var(--ui-accent))]" />
                  {t(value === "driver" ? "ours" : "partner")}
                </label>
              ))}
            </div>
          </fieldset>
          {who === "driver" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Field htmlFor="assign-driver" label={t("driverField")} error={missing && !driver ? t("chooseDriver") : undefined}>
                {select("assign-driver", driver, setDriver, options.data?.drivers, options.isPending ? kit("loading") : t("choose"))}
              </Field>
              <Field htmlFor="assign-vehicle" label={t("vehicle")} optional={t("optional")}>
                {select("assign-vehicle", vehicle, setVehicle, options.data?.vehicles, t("noVehicle"))}
              </Field>
            </div>
          ) : (
            <>
              <Field htmlFor="assign-partner" label={t("partner")} error={missing && !partner ? t("choosePartner") : undefined}>
                {select("assign-partner", partner, setPartner, [...(options.data?.partners ?? []), ...(pickup ? [{ value: OTHER, label: t("otherPartner") }] : [])], options.isPending ? kit("loading") : t("choose"))}
              </Field>
              {partner === OTHER ? (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field htmlFor="assign-partner-name" label={t("partnerName")} error={missing && !other.name.trim() ? t("typePartner") : undefined}>
                    <input id="assign-partner-name" className={fieldClasses} value={other.name} onChange={(event) => change(setOther)({ ...other, name: event.target.value })} />
                  </Field>
                  <Field htmlFor="assign-partner-boxes" label={t("partnerBoxes")} optional={t("optional")}>
                    <input id="assign-partner-boxes" type="number" min={1} inputMode="numeric" className={fieldClasses} value={other.boxes} onChange={(event) => change(setOther)({ ...other, boxes: event.target.value })} />
                  </Field>
                </div>
              ) : null}
            </>
          )}
          <Field
            htmlFor="assign-notes"
            label={t(pickup ? "reason" : "notes")}
            optional={needsReason ? undefined : t("optional")}
            error={missing && needsReason && !notes.trim() ? t("typeReason") : undefined}
          >
            <textarea rows={2} className={fieldClasses} value={notes} onChange={(event) => change(setNotes)(event.target.value)} />
          </Field>
          {error ? <Notice tone="danger" role="alert">{error}</Notice> : null}
          <div className="flex flex-wrap justify-end gap-2">
            <ActionButton onClick={onClose} disabled={saving}>{kit("cancel")}</ActionButton>
            <ActionButton type="submit" kind="main" busy={saving}>{t("save")}</ActionButton>
          </div>
        </form>
      </ModalContent>
    </Modal>
  );
}
