"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { cn, ConfirmDialog } from "@masarx/ui/client";
import { ActionButton, Card, Choice, Field, fieldClasses, Notice, Technical } from "../../../_kit";
import { usePortal, useShipmentStatus } from "../../../_kit/client";
import { getShipmentModifyAllowedFields } from "../../../../../../packages/ui/src/shipment-amend-cancel-policy";
import {
  ADDRESS_FIELDS,
  blockedReason,
  EDIT_FIELDS,
  isShipmentOperation,
  SHIPMENT_OPERATIONS,
  type ChangeState,
  type ShipmentAmendCancelOptions,
  type ShipmentOperation,
} from "./operations";

const LONG = new Set(["special_instructions", "metadata_json", "references_json", "raw_input", "additional_directions", "line1"]);
const LTR = new Set(["client_reference_number", "carrier_reference_number", "cod_amount", "metadata_json", "references_json", "postal_code", "building_number", "country"]);
const RAW = new Set(["metadata_json", "references_json"]);

type Props = {
  action: (previous: ChangeState, formData: FormData) => Promise<ChangeState>;
  shipmentId: string;
  options: ShipmentAmendCancelOptions;
  current: Record<string, string>;
  /** Change to open first, from the address. */
  start?: string;
  testId: string;
};

/** One change at a time: choose it, see why it is closed or fill it in, send. */
export function ChangeForm({ action, shipmentId, options, current, start = "", testId }: Props) {
  const t = useTranslations("portal.changes.edit");
  const kit = useTranslations("portal.kit.page");
  const { href } = usePortal();
  const shipmentStatus = useShipmentStatus();
  const [state, send, pending] = React.useActionState(action, { status: "idle" } as ChangeState);
  const operations = SHIPMENT_OPERATIONS.filter((entry) => entry !== "return" || options.operations?.return);
  const [operation, setOperation] = React.useState<ShipmentOperation>(() =>
    isShipmentOperation(start) && operations.includes(start) ? start : (operations.find((entry) => !blockedReason(entry, options)) ?? "modify")
  );
  const [confirming, setConfirming] = React.useState(false);
  const form = React.useRef<HTMLFormElement>(null);
  const allowed = getShipmentModifyAllowedFields(options);
  const locked = pending || state.locked === true;

  const why = (entry: ShipmentOperation) => {
    const reason = blockedReason(entry, options);
    if (!reason) return null;
    if (reason.key === "window") return reason.hours ? t("blocked.window", { hours: reason.hours }) : t("blocked.windowOver");
    if (reason.key === "status") {
      return reason.allowed.length
        ? t("blocked.status", { statuses: reason.allowed.map((status) => shipmentStatus(status).label).join(t("comma")) })
        : t("blocked.other");
    }
    return t(`blocked.${reason.key}`);
  };
  const closed = why(operation);
  const off = locked || Boolean(closed);
  const final = operation === "cancel" || operation === "return";
  const shown = state.operation === undefined || state.operation === operation ? state : ({ status: "idle" } as ChangeState);

  const field = (name: string, server: string, value: string, disabled: boolean, rest?: Record<string, unknown>) => {
    const shared = {
      name,
      defaultValue: value,
      disabled,
      dir: LTR.has(name) ? "ltr" : "auto",
      className: cn(fieldClasses, LONG.has(name) && name !== "line1" && "py-2.5", LTR.has(name) && "rtl:text-end", RAW.has(name) && "font-mono"),
      "data-testid": `${testId}-${operation}-${name.replace(/_json$/, "").replace(/reference_number$/, "reference").replace(/_/g, "-")}`,
      ...rest,
    };
    return (
      <Field key={name} htmlFor={`${operation}-${name}`} label={t(`fields.${server}`)} className={LONG.has(name) ? "sm:col-span-2" : undefined}>
        {LONG.has(name) && name !== "line1" ? <textarea rows={RAW.has(name) ? 3 : 2} {...shared} /> : <input {...shared} />}
      </Field>
    );
  };

  const words = shown.message ?? (shown.code
    ? t(`results.${shown.code}`, { fields: (shown.fields ?? []).map((name) => (t.has(`fields.${name}`) ? t(`fields.${name}`) : name)).join(t("comma")) })
    : "");

  return (
    <>
      <Card>
        <fieldset>
          <legend className="mb-2 font-medium">{t("what")}</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {operations.map((entry) => (
              <Choice
                key={entry}
                name="operation-choice"
                value={entry}
                label={t(`operations.${entry}`)}
                hint={blockedReason(entry, options) ? t("notNow") : null}
                checked={operation === entry}
                disabled={pending}
                onChange={() => setOperation(entry)}
                data-testid={`${testId}-choose-${entry}`}
              />
            ))}
          </div>
        </fieldset>
      </Card>

      <form
        key={operation}
        ref={form}
        action={send}
        data-testid={`${testId}-${operation}-form`}
        className="flex flex-col gap-4"
        // React empties a form after its action; keep what was typed.
        onReset={(event) => event.preventDefault()}
      >
        <input type="hidden" name="shipment_id" value={shipmentId} />
        <input type="hidden" name="operation" value={operation} />
        <Card>
          {closed ? <Notice tone="warning" role="status" className="mb-4">{closed}</Notice> : null}
          {operation === "modify" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              {EDIT_FIELDS.filter(([name]) => !RAW.has(name)).map(([name, server]) =>
                field(name, server, current[name] ?? "", off || !allowed.has(server), name === "cod_amount" ? { inputMode: "decimal" } : undefined)
              )}
              <div className="sm:col-span-2">
                <Technical label={t("extra")}>
                  <div className="grid gap-4 pt-3">
                    {EDIT_FIELDS.filter(([name]) => RAW.has(name)).map(([name, server]) => field(name, server, "", off || !allowed.has(server)))}
                  </div>
                </Technical>
              </div>
            </div>
          ) : null}
          {operation === "reschedule" ? (
            <Field htmlFor="reschedule-day" label={t("fields.slot_date")} className="max-w-xs">
              <input type="date" name="slot_date" defaultValue={current.promised_delivery_date ?? ""} disabled={off} className={fieldClasses} data-testid={`${testId}-reschedule-slot-date`} />
            </Field>
          ) : null}
          {operation === "address" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              {ADDRESS_FIELDS.map((name) => field(name, name, name === "raw_input" ? "" : (current[`address_${name}`] ?? (name === "country" ? (options.policy?.address_default_country_code ?? "") : "")), off))}
              <Field htmlFor="address-short" label={t("fields.sa_short_code")} optional={t("optional")}>
                <input name="sa_short_code" dir="ltr" autoCapitalize="characters" disabled={off} className={cn(fieldClasses, "font-mono rtl:text-end")} data-testid={`${testId}-address-short-code`} />
              </Field>
              <div className="grid grid-cols-2 gap-4">
                {(["latitude", "longitude"] as const).map((name) => (
                  <Field key={name} htmlFor={`address-${name}`} label={t(`fields.${name}`)}>
                    <input name={name} dir="ltr" inputMode="decimal" disabled={off} className={cn(fieldClasses, "font-mono rtl:text-end")} data-testid={`${testId}-address-${name}`} />
                  </Field>
                ))}
              </div>
            </div>
          ) : null}
          {final ? (
            <Field htmlFor={`${operation}-reason`} label={t("fields.reason")} optional={t("optional")}>
              <textarea name="reason" rows={3} dir="auto" disabled={off} className={cn(fieldClasses, "py-2.5")} data-testid={`${testId}-${operation}-reason`} />
            </Field>
          ) : null}
        </Card>

        {shown.status !== "idle" && !pending ? (
          <Notice
            tone={shown.status === "success" ? "success" : "danger"}
            icon={shown.status === "success" ? "check" : "alert"}
            role={shown.status === "success" ? "status" : "alert"}
            data-testid={`${testId}-${shown.status}`}
            actions={<a className="font-semibold underline" href={href(`/resources/shipments?id=${shipmentId}`)}>{t("toShipment")}</a>}
          >
            {words}
          </Notice>
        ) : null}

        <div>
          <ActionButton
            type={final ? "button" : "submit"}
            kind={final ? "danger" : "main"}
            busy={pending}
            disabled={off || (operation === "modify" && allowed.size === 0)}
            onClick={final ? () => setConfirming(true) : undefined}
            className="max-md:w-full"
            data-testid={`${testId}-${operation}-submit`}
          >
            {t(`send.${operation}`)}
          </ActionButton>
        </div>
      </form>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={() => form.current?.requestSubmit()}
        title={t(operation === "return" ? "confirm.returnTitle" : "confirm.cancelTitle")}
        description={t(operation === "return" ? "confirm.returnText" : "confirm.cancelText", { number: current.tracking_number ?? "" })}
        confirmLabel={t(`send.${operation}`)}
        cancelLabel={t("confirm.keep")}
        tone="danger"
        testIdPrefix={testId}
      />
      {state.runId ? (
        <Technical label={kit("technical")}>
          <p className="py-2">{t("run")} <bdi className="font-mono text-[13px]">{state.runId}</bdi></p>
        </Technical>
      ) : null}
    </>
  );
}
