"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  createUiClient,
  type UiShipmentChangeRequestInput,
  type UiShipmentChangeRequestStatus,
  type UiShipmentChangeRequestType,
} from "@masarx/api";
import { cn, formatUiError } from "@masarx/ui/client";
import { ActionButton, ActionLink, Blank, Card, Chip, Choice, Field, fieldClasses, Notice, PageHead, Screen, type Tone } from "../../../../_kit";
import { useFormat, usePortal, useShipmentStatus } from "../../../../_kit/client";
import { parsePin, parseShortAddress } from "./address-input";

type Kind = UiShipmentChangeRequestType;
type Request = NonNullable<UiShipmentChangeRequestStatus["requests"]>[number];

const TONES: Record<Request["state"], Tone> = {
  pending_review: "info",
  apply_failed: "info",
  applied: "success",
  rejected: "danger",
};

const EMPTY = { address: "", short: "", pin: "", notes: "", why: "" };
const KINDS = ["reschedule_date", "location_change", "cancel", "return"] as const;
const ROUTE_FROZEN = "shipment_route_frozen";
const isStop = (kind: Kind | null): kind is "cancel" | "return" => kind === "cancel" || kind === "return";

export function ShipmentChange({ shipmentId, canAsk }: { shipmentId: string | null; canAsk: boolean }) {
  const t = useTranslations("portal.changes.request");
  const kit = useTranslations("portal.kit");
  const { href } = usePortal();
  const shipmentStatus = useShipmentStatus();
  const enabled = Boolean(shipmentId) && canAsk;

  const status = useQuery({
    queryKey: ["shipment-change-requests", shipmentId],
    enabled,
    queryFn: () => createUiClient().shipmentChangeRequestStatus(shipmentId!),
  });
  const shipment = useQuery({
    queryKey: ["shipment-change-shipment", shipmentId],
    enabled,
    queryFn: () => createUiClient().getResource("shipments", shipmentId!),
  });

  const record = shipment.data ?? null;
  const tracking = typeof record?.tracking_number === "string" ? record.tracking_number : "";
  const chip = record?.status ? shipmentStatus(record.status) : null;
  const back = shipmentId ? href(`/resources/shipments?id=${shipmentId}`) : href("/resources/shipments");

  const list = <ActionLink href={href("/resources/shipments")}>{t("toShipments")}</ActionLink>;
  let body: React.ReactNode;
  if (!shipmentId) {
    body = <Card><Blank action={list}>{t("pickShipment")}</Blank></Card>;
  } else if (!canAsk) {
    body = <Card><Blank action={list}>{t("notAllowed")}</Blank></Card>;
  } else if (status.isPending) {
    body = (
      <Card>
        <div role="status" aria-label={kit("list.loading")} className="flex flex-col gap-3">
          {[60, 90, 40].map((width) => (
            <span key={width} className="h-11 rounded-lg bg-ui-highlight motion-safe:animate-pulse" style={{ width: `${width}%` }} />
          ))}
        </div>
      </Card>
    );
  } else if (status.error) {
    body = (
      <Card>
        <Blank action={<ActionButton icon="refresh" onClick={() => void status.refetch()}>{kit("list.retry")}</ActionButton>}>
          <p role="alert">{formatUiError(status.error, t("failed"))}</p>
        </Blank>
      </Card>
    );
  } else if (!status.data?.ok) {
    body = <Card><Blank action={list}>{t("notFound")}</Blank></Card>;
  } else {
    body = (
      <>
        <RequestForm
          shipmentId={shipmentId}
          status={status.data}
          shipmentStatus={chip?.label ?? ""}
          currentDay={String(record?.promised_delivery_date ?? "").slice(0, 10)}
        />
        <Requests requests={status.data.requests ?? []} />
      </>
    );
  }

  return (
    <Screen narrow data-testid="portal-shipment-change">
      <PageHead
        title={t("title")}
        sub={tracking ? <bdi className="font-mono">{tracking}</bdi> : null}
        status={chip ? <Chip tone={chip.tone}>{chip.label}</Chip> : null}
        back={{ href: back, label: shipmentId ? t("toShipment") : t("toShipments") }}
      />
      {body}
    </Screen>
  );
}

function RequestForm({ shipmentId, status, shipmentStatus, currentDay }: { shipmentId: string; status: UiShipmentChangeRequestStatus; shipmentStatus: string; currentDay: string }) {
  const t = useTranslations("portal.changes.request");
  const format = useFormat();
  const queryClient = useQueryClient();
  const types = status.request_types ?? [];
  const day = types.find((entry) => entry.request_type === "reschedule_date");
  const days = day?.available_dates ?? [];
  const otherDays = days.filter((date) => date !== currentDay);

  const blocked = (kind: Kind): string | null => {
    const entry = types.find((item) => item.request_type === kind);
    if (entry?.allowed) return kind === "reschedule_date" && !otherDays.length ? t("blocked.noDays") : null;
    if (entry?.pending_support_case_id) return t("blocked.pending");
    if (entry?.reason === "shipment_status_not_allowed") return shipmentStatus ? t("blocked.status", { status: shipmentStatus }) : t("blocked.statusUnknown");
    if (entry?.reason === "shipment_delete_window_expired") return t("blocked.window");
    if (entry?.reason === ROUTE_FROZEN) return t("blocked.routeFrozen");
    if (entry?.reason === "request_type_disabled") return t("blocked.disabled");
    return t("blocked.other");
  };
  // An older server does not name a cancellation or return at all; those choices then stay out.
  const shown = KINDS.filter((kind) => !isStop(kind) || types.some((entry) => entry.request_type === kind));
  const open = shown.filter((kind) => !blocked(kind));

  const [picked, setPicked] = React.useState<Kind | null>(null);
  const [date, setDate] = React.useState("");
  const [fields, setFields] = React.useState(EMPTY);
  const [errors, setErrors] = React.useState<Partial<Record<"date" | "address" | "short" | "pin" | "why", string>>>({});
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const attempt = React.useRef<{ content: string; id: string } | null>(null);
  const formRef = React.useRef<HTMLFormElement>(null);
  // Cancelling is never chosen for the person.
  const kind = picked && open.includes(picked) ? picked : (open.find((entry) => !isStop(entry)) ?? null);

  const change = (patch: Partial<typeof EMPTY>) => {
    setFields((current) => ({ ...current, ...patch }));
    setErrors({});
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!kind || busy) return;
    const notes = fields.notes.trim();
    const short = parseShortAddress(fields.short);
    const pin = parsePin(fields.pin);
    const found: typeof errors = {};
    if (kind === "reschedule_date") {
      if (!date) found.date = t("errors.day");
    } else if (isStop(kind)) {
      if (!fields.why.trim()) found.why = t("errors.why");
    } else {
      if (!fields.address.trim()) found.address = t("errors.address");
      if (!short) found.short = t("errors.short");
      if (!pin) found.pin = t(/^https?:/i.test(fields.pin.trim()) ? "errors.pinLink" : "errors.pin");
    }
    setErrors(found);
    setResult(null);
    if (Object.keys(found).length) {
      window.requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>("[aria-invalid=true], [data-invalid=true] input")?.focus());
      return;
    }
    const body =
      kind === "reschedule_date"
        ? { request_type: kind, payload: { requested_date: date, ...(notes ? { notes } : {}) } }
        : isStop(kind)
          ? { request_type: kind, payload: { reason: fields.why.trim() } }
          : { request_type: kind, payload: { address_text: fields.address.trim(), short_national_address: short!, map_pin: pin!, ...(notes ? { notes } : {}) } };
    // The same request sent again keeps its id, so a lost answer never makes a second one.
    const content = JSON.stringify(body);
    if (attempt.current?.content !== content) attempt.current = { content, id: crypto.randomUUID() };
    setBusy(true);
    try {
      const answer = await createUiClient().submitShipmentChangeRequest({
        shipment_id: shipmentId,
        client_request_id: attempt.current.id,
        ...body,
      } as UiShipmentChangeRequestInput);
      if (answer.ok) {
        attempt.current = null;
        setResult({ tone: "success", text: t("sent") });
        setDate("");
        setFields(EMPTY);
        setPicked(null);
      } else {
        const code = answer.error?.code ?? "";
        const text = answer.error?.reason === ROUTE_FROZEN ? t("blocked.routeFrozen") : t.has(`codes.${code}`) ? t(`codes.${code}`) : t("codes.other");
        setResult({ tone: "danger", text });
      }
      await queryClient.invalidateQueries({ queryKey: ["shipment-change-requests", shipmentId] });
    } catch (error) {
      setResult({ tone: "danger", text: formatUiError(error, t("codes.network")) });
    } finally {
      setBusy(false);
    }
  };

  const outcome = (
    <div aria-live="polite" className="empty:-mb-4">
      {result ? (
        <Notice tone={result.tone} icon={result.tone === "success" ? "check" : "alert"} role={result.tone === "danger" ? "alert" : undefined} data-testid={`portal-shipment-change-${result.tone === "success" ? "sent" : "error"}`}>
          {result.text}
        </Notice>
      ) : null}
    </div>
  );

  return (
    <form ref={formRef} onSubmit={submit} noValidate className="flex flex-col gap-4" data-testid="portal-shipment-change-form">
      <Card className="flex flex-col gap-5">
        <fieldset>
          <legend className="mb-2 font-medium">{t("what")}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {shown.map((entry) => (
              <Choice
                key={entry}
                name="kind"
                value={entry}
                label={t(`kinds.${entry}`)}
                hint={blocked(entry)}
                disabled={Boolean(blocked(entry)) || busy}
                checked={kind === entry}
                onChange={() => {
                  setPicked(entry);
                  setErrors({});
                  setResult(null);
                }}
                data-testid={`portal-shipment-change-${entry}`}
              />
            ))}
          </div>
        </fieldset>

        {kind === "reschedule_date" ? (
          <fieldset data-invalid={errors.date ? true : undefined} aria-describedby={errors.date ? "change-day-error" : undefined}>
            <legend className="mb-2 font-medium">{t("day")}</legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {days.map((value) => (
                <Choice
                  key={value}
                  name="date"
                  value={value}
                  label={format.day(value)}
                  hint={value === currentDay ? t("currentDay") : null}
                  disabled={value === currentDay || busy}
                  checked={date === value}
                  onChange={() => {
                    setDate(value);
                    setErrors({});
                  }}
                />
              ))}
            </div>
            {errors.date ? <p id="change-day-error" role="alert" className="mt-2 text-[13px] text-ui-danger">{errors.date}</p> : null}
          </fieldset>
        ) : null}

        {kind === "location_change" ? (
          <>
            <Field htmlFor="change-address" label={t("address")} hint={t("addressHint")} error={errors.address}>
              <textarea rows={2} dir="auto" value={fields.address} disabled={busy} onChange={(event) => change({ address: event.target.value })} className={cn(fieldClasses, "py-2.5")} />
            </Field>
            <div className="grid gap-5 sm:grid-cols-2">
              <Field htmlFor="change-short" label={t("short")} hint={t("shortHint")} error={errors.short}>
                <input dir="ltr" autoComplete="off" autoCapitalize="characters" value={fields.short} disabled={busy} onChange={(event) => change({ short: event.target.value })} className={cn(fieldClasses, "font-mono uppercase rtl:text-end")} />
              </Field>
              <Field htmlFor="change-pin" label={t("pin")} hint={t("pinHint")} error={errors.pin}>
                <input dir="ltr" autoComplete="off" inputMode="url" value={fields.pin} disabled={busy} onChange={(event) => change({ pin: event.target.value })} className={cn(fieldClasses, "font-mono rtl:text-end")} />
              </Field>
            </div>
          </>
        ) : null}

        {isStop(kind) ? (
          <Field htmlFor="change-why" label={t("why")} hint={t(`whyHint.${kind}`)} error={errors.why}>
            <textarea rows={2} dir="auto" maxLength={1000} value={fields.why} disabled={busy} onChange={(event) => change({ why: event.target.value })} className={cn(fieldClasses, "py-2.5")} />
          </Field>
        ) : kind ? (
          <Field htmlFor="change-notes" label={t("notes")} optional={t("optional")}>
            <textarea rows={2} dir="auto" maxLength={1000} value={fields.notes} disabled={busy} onChange={(event) => change({ notes: event.target.value })} className={cn(fieldClasses, "py-2.5")} />
          </Field>
        ) : null}
      </Card>
      {outcome}
      {kind ? (
        <div className="flex flex-wrap items-center gap-3">
          <ActionButton type="submit" kind="main" icon="send" busy={busy} className="max-md:w-full" data-testid="portal-shipment-change-submit">
            {t("send")}
          </ActionButton>
          <p className="text-[13px] text-ui-subtle">{t("reviewed")}</p>
        </div>
      ) : null}
    </form>
  );
}

function Requests({ requests }: { requests: Request[] }) {
  const t = useTranslations("portal.changes.request");
  const format = useFormat();
  const { scopeType } = usePortal();
  const by = (from: Request["requested_by"]) =>
    from === "recipient" ? "byRecipient" : from === scopeType ? "byYou" : from === "client" ? "byClient" : "byTheSender";
  if (!requests.length) return null;
  return (
    <Card title={t("earlier")} flush>
      <ul className="divide-y divide-ui-border/60 border-t border-ui-border/60" data-testid="portal-shipment-change-requests">
        {requests.map((request) => {
          const value = request.requested_value;
          const asked = value?.requested_date
            ? format.date(value.requested_date)
            : value?.reason || [value?.address_text, value?.short_national_address].filter(Boolean).join(" · ");
          return (
            <li key={request.support_case_id} className="px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 font-medium">{t(`kinds.${request.request_type}`)}</span>
                <Chip tone={TONES[request.state] ?? "neutral"}>{t(`states.${request.state}`)}</Chip>
              </div>
              {asked ? <p className="mt-1 break-words"><bdi>{asked}</bdi></p> : null}
              {request.decision_reason ? <p className="mt-1 text-ui-muted">{t("reason", { reason: request.decision_reason })}</p> : null}
              <p className="mt-1 text-[13px] text-ui-subtle">
                {t(by(request.requested_by), { time: format.dateTime(request.created_at) })}
              </p>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
