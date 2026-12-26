"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { formatUiError, Modal, ModalContent, ModalTitle, useToast } from "@masarx/ui/client";
import { ActionButton, Field, fieldClasses, Notice } from "../../../_kit";
import { usePortal, useSettingText, type Row } from "../../../_kit/client";
import { text } from "../../../resources/_parts/resource-spec";
import { fromZonedInput, toZonedInput } from "../../../resources/_parts/zoned";
import { TypedTimeNote } from "../../../_kit/typed-time-note";

const ADDRESS = ["line1", "line2", "building_number", "district", "city", "province", "postal_code", "country", "additional_directions"] as const;
const EMPTY = {
  client: "", sender: "", branch: "", start: "", end: "", boxes: "1", tracking: "", clientReference: "", carrierReference: "",
  line1: "", line2: "", building_number: "", district: "", city: "", province: "", postal_code: "", country: "", additional_directions: "",
};
export type PickupForm = typeof EMPTY;
export type PickupProblem = "client" | "start" | "end" | "boxes" | "line1" | "city";

/** What still has to be filled in or put right, in the order of the form. */
export function pickupProblems(form: PickupForm, clientFixed: boolean): PickupProblem[] {
  const boxes = Number(form.boxes);
  return [
    ...(clientFixed || form.client ? [] : ["client" as const]),
    ...(form.line1.trim() ? [] : ["line1" as const]),
    ...(form.city.trim() ? [] : ["city" as const]),
    ...(form.start ? [] : ["start" as const]),
    ...(form.end && form.end > form.start ? [] : ["end" as const]),
    ...(Number.isInteger(boxes) && boxes > 0 ? [] : ["boxes" as const]),
  ];
}

export function pickupInput(form: PickupForm, organizationId: string, timeZone: string, idempotencyKey: string) {
  const value = (key: keyof PickupForm) => form[key].trim() || null;
  const address = Object.fromEntries(ADDRESS.map((key) => [key, form[key].trim()]));
  return {
    organization_id: organizationId,
    client_id: form.client,
    sender_id: value("sender"),
    branch_id: value("branch"),
    requested_window_start_at: fromZonedInput(form.start, timeZone),
    requested_window_end_at: fromZonedInput(form.end, timeZone),
    box_count: Number(form.boxes),
    tracking_number: value("tracking"),
    client_reference_number: value("clientReference"),
    carrier_reference_number: value("carrierReference"),
    origin_address: {
      raw_input: ["building_number", "line1", "line2", "district", "city", "province", "postal_code", "country"].map((key) => address[key]).filter(Boolean).join(", "),
      ...address,
    },
    idempotency_key: idempotencyKey,
    metadata: { source: "portal.operations.pickups.requests.create" },
  };
}

/** The same form for a client or a sender: the server takes who asks from the signed-in person. */
export function ownPickupInput(form: PickupForm, timeZone: string, idempotencyKey: string) {
  return {
    ...(form.sender ? { sender_id: form.sender } : {}),
    window_start_at: fromZonedInput(form.start, timeZone),
    window_end_at: fromZonedInput(form.end, timeZone),
    box_count: Number(form.boxes),
    client_reference_number: form.clientReference.trim() || null,
    origin_address: Object.fromEntries(ADDRESS.map((key) => [key, form[key].trim()])),
    idempotency_key: idempotencyKey,
  };
}

/** Where this sender was collected from last time; most senders ship from one place. */
export function lastAddress(rows: Row[], sender: string): Partial<PickupForm> | null {
  const last = rows
    .filter((row) => sender && row.sender_id === sender && text(row.origin_line1))
    .sort((a, b) => text(b.requested_window_start_at).localeCompare(text(a.requested_window_start_at)))[0];
  return last ? Object.fromEntries(ADDRESS.map((key) => [key, text(last[`origin_${key}`]) || EMPTY[key]])) : null;
}

const COUNTRIES = ["SA", "AE", "BH", "KW", "OM", "QA", "EG", "JO"];

/** Every client, sender or branch the person may choose, a page at a time. */
async function choices(resource: string, filters: Record<string, string> = {}): Promise<Row[]> {
  const ui = createUiClient();
  const rows: Row[] = [];
  // shortcut: lists stop at 1000 names; add a server search here when an organization has more.
  while (rows.length < 1000) {
    const page = await ui.listResource(resource, filters, 100, rows.length, null);
    rows.push(...(page.items as Row[]));
    if (page.items.length < Math.min(Number(page.limit) || 100, 100)) break;
  }
  return rows;
}

const nameOf = (row: Row) => text(row.name) || text(row.brand_name) || text(row.code) || text(row.slug);

type OwnResult = { ok?: boolean; tracking_number?: string; error?: { code?: string } } | null;

export function NewPickup({ onClose, onDone }: { onClose: () => void; onDone: () => Promise<void> }) {
  const t = useTranslations("portal.pickups.new");
  const { organization, scopeType, scopeId, timeZone } = usePortal();
  const { toast } = useToast();
  const locale = useLocale();
  const queries = useQueryClient();
  const [reused, setReused] = React.useState(false);
  const ownSender = scopeType === "sender" ? scopeId : null;
  const ownClient = scopeType === "client" ? scopeId : null;
  const [form, setForm] = React.useState<PickupForm>({ ...EMPTY, client: ownClient ?? "", sender: ownSender ?? "" });
  const [key, setKey] = React.useState(() => crypto.randomUUID());
  const [checked, setChecked] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [leaving, setLeaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const formRef = React.useRef<HTMLFormElement>(null);

  // The server works out who asks from the signed-in person, and which client a sender belongs to.
  const own = Boolean(ownClient || ownSender);
  const clients = useQuery({ queryKey: ["portal-pickup-clients"], enabled: !own, queryFn: () => choices("clients") });
  const client = ownClient ?? form.client;
  const senders = useQuery({ queryKey: ["portal-pickup-senders", client], enabled: Boolean(client) && !ownSender, queryFn: () => choices("senders", { client_id: client }) });
  const chosen = clients.data?.find((row) => row.id === client);
  const organizationId = text(chosen?.organization_id) || organization?.id || "";
  const branches = useQuery({ queryKey: ["portal-pickup-branches", organizationId], enabled: Boolean(organizationId) && !own, queryFn: () => choices("branches", { organization_id: organizationId }) });
  // A client may not be allowed to list its senders; that choice is optional.
  const choicesError = clients.error ?? (ownClient ? null : senders.error) ?? null;

  const dirty = Object.entries(form).some(([name, value]) => value !== { ...EMPTY, client: ownClient ?? "", sender: ownSender ?? "" }[name as keyof PickupForm]);
  const problems = checked ? pickupProblems({ ...form, client }, own) : [];
  const set = (patch: Partial<PickupForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setKey(crypto.randomUUID());
  };
  const pickSender = (sender: string) => {
    const known = queries.getQueriesData<{ rows: Row[] }>({ queryKey: ["portal-pickups", "requests"] }).flatMap(([, data]) => data?.rows ?? []);
    const address = lastAddress(known, sender);
    // Never replaces an address someone typed.
    const free = reused || !form.line1.trim();
    set({ sender, ...(free && address ? address : {}) });
    if (free) setReused(Boolean(address));
  };
  const homeCountry = useSettingText("tenant_phone_country_code", "iso_code").value;
  const country = form.country || homeCountry;
  const countries = new Intl.DisplayNames([locale], { type: "region" });
  const close = () => (saving ? undefined : dirty ? setLeaving(true) : onClose());

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setChecked(true);
    const found = pickupProblems({ ...form, client }, own);
    if (found.length || (!own && !organizationId)) {
      if (!own && !organizationId) setError(t("noOrganization"));
      if (found[0]) formRef.current?.querySelector<HTMLElement>(`#pickup-${found[0]}`)?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const ui = createUiClient();
      const result = own
        ? await ui.rpc<OwnResult>("portal_pickup_request_v1", { p_input: ownPickupInput({ ...form, country }, timeZone, key) })
        : await ui.rpc<OwnResult>("create_pickup_request_v1", { p_input: pickupInput({ ...form, client, country }, organizationId, timeZone, key) });
      if (own && result?.ok !== true) {
        const code = text(result?.error?.code);
        setError(t.has(`refused.${code}`) ? t(`refused.${code}`) : t("failed"));
        setSaving(false);
        return;
      }
      toast({ tone: "success", title: result?.tracking_number ? t("doneNumber", { number: result.tracking_number }) : t("done") });
      onClose();
      await onDone();
    } catch (cause) {
      setError(formatUiError(cause, t("failed")));
      setSaving(false);
    }
  };

  const input = (name: keyof PickupForm, props: React.InputHTMLAttributes<HTMLInputElement> & { needed?: boolean; className?: string } = {}) => {
    const { needed, className, ...rest } = props;
    const problem = (problems as string[]).includes(name) ? t(`errors.${name}`) : undefined;
    return (
      <Field htmlFor={`pickup-${name}`} label={t(`fields.${name}`)} optional={needed ? undefined : t("optional")} error={problem} className={className}>
        <input className={fieldClasses} value={form[name]} onChange={(event) => set({ [name]: event.target.value })} {...rest} />
      </Field>
    );
  };
  const select = (name: "client" | "sender" | "branch", rows: Row[] | undefined, none: string, needed = false, disabled = false) => (
    <Field htmlFor={`pickup-${name}`} label={t(`fields.${name}`)} optional={needed ? undefined : t("optional")} error={(problems as string[]).includes(name) ? t(`errors.${name}`) : undefined}>
      <select className={fieldClasses} value={form[name]} disabled={disabled} onChange={(event) => (name === "sender" ? pickSender(event.target.value) : set({ [name]: event.target.value, ...(name === "client" ? { sender: "", branch: "" } : {}) }))}>
        <option value="">{none}</option>
        {(rows ?? []).map((row) => <option key={String(row.id)} value={String(row.id)}>{nameOf(row)}</option>)}
      </select>
    </Field>
  );
  const heading = "text-[15px] font-semibold";

  return (
    <Modal open onOpenChange={(open: boolean) => (open ? undefined : close())}>
      <ModalContent aria-describedby={undefined} className="max-h-[calc(100dvh-2rem)] max-w-2xl overflow-y-auto text-sm text-ui-ink" data-testid="portal-pickup-requests-create-form">
        <ModalTitle>{t("title")}</ModalTitle>
        <form ref={formRef} className="mt-4 flex flex-col gap-5" onSubmit={submit} noValidate>
          {choicesError ? (
            <Notice
              tone="danger"
              role="alert"
              data-testid="portal-pickup-requests-lookup-error"
              actions={<ActionButton size="sm" onClick={() => void Promise.all([clients, senders].filter((query) => query.isError).map((query) => query.refetch()))}>{t("retry")}</ActionButton>}
            >
              {formatUiError(choicesError, t("choicesFailed"))}
            </Notice>
          ) : null}
          {ownSender ? null : (
            <div className="grid gap-4 sm:grid-cols-2">
              {ownClient ? null : select("client", clients.data, clients.isPending ? t("loading") : t("choose"), true)}
              {select("sender", senders.data, t(client && senders.isPending ? "loading" : "noSender"), false, !client)}
            </div>
          )}
          <section className="flex flex-col gap-4" aria-labelledby="pickup-where">
            <h3 id="pickup-where" className={heading}>{t("where")}</h3>
            <p role="status" className="-mt-3 text-[13px] text-ui-subtle empty:hidden">{reused ? t("reused") : null}</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {input("line1", { needed: true, autoComplete: "off", className: "sm:col-span-2" })}
              {input("building_number")}
              {input("line2")}
              {input("district")}
              {input("city", { needed: true })}
              {input("province")}
              {input("postal_code", { inputMode: "numeric" })}
              <Field htmlFor="pickup-country" label={t("fields.country")}>
                <select className={fieldClasses} value={country} onChange={(event) => set({ country: event.target.value })}>
                  {country ? null : <option value="">{t("choose")}</option>}
                  {[...new Set([homeCountry, ...COUNTRIES, country])].filter(Boolean).map((code) => <option key={code} value={code}>{/^[A-Z]{2}$/.test(code) ? countries.of(code) : code}</option>)}
                </select>
              </Field>
              {input("additional_directions", { className: "sm:col-span-2" })}
            </div>
          </section>
          <section className="flex flex-col gap-4" aria-labelledby="pickup-when">
            <h3 id="pickup-when" className={heading}>{t("when")}</h3>
            <div className="grid gap-4 sm:grid-cols-2">
              {input("start", {
                needed: true, type: "datetime-local",
                // Most windows are a few hours on one day, so the end follows until it is set.
                onChange: (event) => {
                  const start = event.target.value;
                  const plusThree = fromZonedInput(start, "UTC");
                  set({ start, ...(plusThree && (!form.end || form.end <= start) ? { end: toZonedInput(new Date(new Date(plusThree).getTime() + 3 * 3_600_000).toISOString(), "UTC") } : {}) });
                },
              })}
              {input("end", { needed: true, type: "datetime-local", min: form.start || undefined })}
            </div>
            <TypedTimeNote />
          </section>
          <section className="flex flex-col gap-4" aria-labelledby="pickup-what">
            <h3 id="pickup-what" className={heading}>{t("what")}</h3>
            <div className="grid gap-4 sm:grid-cols-2">
              {input("boxes", { needed: true, type: "number", min: 1, inputMode: "numeric" })}
              {own ? null : input("tracking")}
              {input("clientReference")}
              {own ? null : input("carrierReference")}
              {own ? null : select("branch", branches.data, t("noBranch"))}
            </div>
          </section>
          {error ? <Notice tone="danger" role="alert">{error}</Notice> : null}
          {leaving ? (
            <Notice
              tone="warning"
              role="alert"
              actions={
                <>
                  <ActionButton size="sm" autoFocus onClick={() => setLeaving(false)}>{t("keep")}</ActionButton>
                  <ActionButton size="sm" kind="danger" onClick={onClose}>{t("discard")}</ActionButton>
                </>
              }
            >
              {t("leave")}
            </Notice>
          ) : (
            <div className="flex flex-wrap justify-end gap-2">
              <ActionButton onClick={close} disabled={saving}>{t("cancel")}</ActionButton>
              <ActionButton type="submit" kind="main" busy={saving} data-testid="portal-pickup-requests-create-submit">{t("save")}</ActionButton>
            </div>
          )}
        </form>
      </ModalContent>
    </Modal>
  );
}
