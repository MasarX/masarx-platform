"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient, isRetriableNetworkError, isRetriableSupabaseError } from "@masarx/api";
import { formatUiError, useToast } from "@masarx/ui/client";
import { isTimeoutError, resolveUiRpcTimeoutMs, withTimeout } from "../../../../../../../packages/ui/src/promise-timeout";
import { useUnsavedChangesGuard } from "../../../../../../../packages/ui/src/use-unsaved-changes";
import { ActionButton, ActionLink, Blank, Card, Field, fieldClasses, Icon, Notice, PageHead, Screen } from "../../../../_kit";
import { useFormat, usePortal, type Row } from "../../../../_kit/client";
import { text } from "../../../_parts/spec";
import { fromZonedInput, toZonedInput } from "../../../_parts/zoned";

const TEST_ID = "portal-warehouse-transfer-manifest-create";
/** Shipments looked up at the same time when a list is pasted. */
const AT_ONCE = 8;

const NOTHING = { added: 0, twice: [], missing: [], failure: null };

export type TransferForm = { code: string; from: string; to: string; leaves: string; arrives: string };
export type TransferProblem = "number" | "from" | "to" | "same" | "shipments" | "order";

export function splitNumbers(value: string): string[] {
  return [...new Set(value.split(/[\s,;،]+/).map((entry) => entry.trim()).filter(Boolean))];
}

export function transferProblem(form: TransferForm, shipments: number): TransferProblem | null {
  if (!form.from) return "from";
  if (!form.to) return "to";
  if (form.from === form.to) return "same";
  if (!form.code.trim()) return "number";
  if (form.leaves && form.arrives && form.arrives < form.leaves) return "order";
  return shipments ? null : "shipments";
}

/** A number people can read aloud; the letters keep two people in the same minute apart. */
export function suggestCode(now: Date, timeZone: string, random: () => number = Math.random) {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const pick = () => letters[Math.floor(random() * letters.length)];
  return `TRF-${toZonedInput(now.toISOString(), timeZone).replace(/[-:]/g, "").replace("T", "-")}-${pick()}${pick()}`;
}

/** Only addresses inside this app. */
export function safeReturn(value: string | null, fallback: string) {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return fallback;
  const url = new URL(value, "https://app.invalid");
  return url.origin === "https://app.invalid" ? `${url.pathname}${url.search}` : fallback;
}

export function NewTransfer({ returnTo }: { returnTo: string | null }) {
  const t = useTranslations("portal.transfers");
  const f = useTranslations("portal.transfers.form");
  const { basePath, can, href, organization, timeZone } = usePortal();
  const format = useFormat();
  const router = useRouter();
  const { toast } = useToast();
  const back = safeReturn(returnTo, href("/resources/warehouse_transfers"));
  const allowed = can("warehouse_transfers.write");
  const [form, setForm] = React.useState<TransferForm>({ code: "", from: "", to: "", leaves: "", arrives: "" });
  const [suggested, setSuggested] = React.useState("");
  const [shipments, setShipments] = React.useState<{ id: string; label: string }[]>([]);
  const [entry, setEntry] = React.useState("");
  const [pasting, setPasting] = React.useState(false);
  const [pending, setPending] = React.useState(0);
  const [report, setReport] = React.useState<{ added: number; twice: string[]; missing: string[]; failure: string | null }>(NOTHING);
  const onList = React.useRef(new Set<string>());
  const [problem, setProblem] = React.useState<TransferProblem | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const entryRef = React.useRef<HTMLInputElement & HTMLTextAreaElement>(null);

  // After the first paint, so the server and the browser agree on the page.
  React.useEffect(() => {
    const code = suggestCode(new Date(), timeZone);
    setSuggested(code);
    setForm((current) => (current.code ? current : { ...current, code }));
  }, [timeZone]);

  const branches = useQuery({
    queryKey: ["portal-transfer-branches"],
    enabled: allowed,
    queryFn: async () => {
      const rows: Row[] = [];
      // shortcut: the list stops at 1000 branches; add a search here when an organization has more.
      while (rows.length < 1000) {
        const page = await createUiClient().listResource("branches", {}, 100, rows.length, { key: "name", direction: "asc" });
        rows.push(...(page.items as Row[]));
        if (page.items.length < Math.min(Number(page.limit) || 100, 100)) break;
      }
      return rows;
    },
  });
  const organizationOf = (id: string) => text(branches.data?.find((row) => row.id === id)?.organization_id);
  // Someone who sees several companies picks the company with the first branch; both ends belong to it.
  const organizationId = organizationOf(form.from) || organization?.id || "";
  const changed = Boolean(form.from || form.to || form.leaves || form.arrives || shipments.length || entry.trim() || (form.code && form.code !== suggested));
  useUnsavedChangesGuard({ enabled: true, isSubmitting: saving, hasChanges: changed, warningMessage: f("leave") });

  const set = (patch: Partial<TransferForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    setProblem(null);
  };

  // Scans can come faster than the answers, so each one is looked up on its own and nothing waits.
  const add = async () => {
    const numbers = splitNumbers(entry);
    if (!numbers.length) return;
    setEntry("");
    entryRef.current?.focus();
    setPending((current) => current + 1);
    const found: { id: string; label: string }[] = [];
    const missing: string[] = [];
    const twice: string[] = [];
    let failure: string | null = null;
    for (let index = 0; index < numbers.length; index += AT_ONCE) {
      await Promise.all(
        numbers.slice(index, index + AT_ONCE).map(async (number) => {
          try {
            const { items } = await createUiClient().listResource("shipments", { identifier: number }, 2, 0, null);
            const row = items[0] as Row | undefined;
            if (!row || items.length > 1) return void missing.push(number);
            const id = String(row.id);
            if (onList.current.has(id)) return void twice.push(number);
            onList.current.add(id);
            found.push({ id, label: text(row.tracking_number) || number });
          } catch (cause) {
            failure = formatUiError(cause, f("lookupFailed"));
            missing.push(number);
          }
        })
      );
    }
    setShipments((current) => [...found, ...current]);
    // Numbers that were not found stay in sight until they are put right, whatever is scanned next.
    setReport((current) => ({
      added: found.length,
      twice,
      missing: [...new Set([...current.missing.filter((number) => !numbers.includes(number)), ...missing])],
      failure,
    }));
    if (found.length) setProblem(null);
    setPending((current) => current - 1);
  };
  const remove = (id: string) => {
    onList.current.delete(id);
    setShipments((current) => current.filter((shipment) => shipment.id !== id));
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const wrong = transferProblem(form, shipments.length);
    setProblem(wrong);
    if (wrong) {
      document.getElementById(`transfer-${{ number: "number", from: "from", to: "to", same: "to", shipments: "entry", order: "arrives" }[wrong]}`)?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    const code = form.code.trim();
    const ui = createUiClient();
    const create = () =>
      withTimeout(
        ui.createWarehouseTransferManifest({
          organizationId,
          transferCode: code,
          fromBranchId: form.from,
          toBranchId: form.to,
          shipmentIds: shipments.map((shipment) => shipment.id),
          plannedDispatchAt: fromZonedInput(form.leaves, timeZone),
          plannedReceiveAt: fromZonedInput(form.arrives, timeZone),
          metadata: { source: "ui.transfer_manifest_create", app_base_path: basePath, return_to: back },
        }),
        resolveUiRpcTimeoutMs()
      );
    try {
      // The transfer number makes a second try safe: the server returns the same transfer.
      const result = await create().catch(async (cause) => {
        if (!isTimeoutError(cause) && !isRetriableSupabaseError(cause) && !isRetriableNetworkError(cause)) throw cause;
        await new Promise((resolve) => setTimeout(resolve, 800));
        return create();
      });
      const id = String(result?.transfer_id ?? result?.warehouse_transfer_id ?? "").trim();
      if (!id) throw new Error("no transfer id");
      toast({ tone: "success", title: f(String(result?.operation ?? "").trim() === "inserted" ? "createdTitle" : "reusedTitle", { code }) });
      const url = new URL(back, window.location.origin);
      url.searchParams.set("id", id);
      url.searchParams.set("detail_open", "1");
      router.push(`${url.pathname}${url.search}`);
    } catch (cause) {
      setError(isTimeoutError(cause) ? f("timeout") : formatUiError(cause, f("failed")));
      setSaving(false);
    }
  };

  const head = <PageHead title={t("new")} back={{ href: back, label: f("back") }} />;
  if (!allowed || !organization) {
    return (
      <Screen narrow data-testid={`${TEST_ID}-ready`}>
        {head}
        <div data-testid={`${TEST_ID}-permissions`}><Blank action={<ActionLink href={back}>{f("back")}</ActionLink>}>{f(allowed ? "noOrganization" : "denied")}</Blank></div>
      </Screen>
    );
  }
  const problemFor = (...kinds: TransferProblem[]) => (problem && kinds.includes(problem) ? f(`errors.${problem}`) : undefined);
  const branch = (name: "from" | "to") => (
    <Field htmlFor={`transfer-${name}`} label={t(name)} error={name === "from" ? problemFor("from") : problemFor("to", "same")}>
      <select
        className={fieldClasses}
        value={form[name]}
        disabled={branches.isPending}
        data-testid={`${TEST_ID}-${name}-branch`}
        onChange={(event) => set({ [name]: event.target.value, ...(name === "from" && organizationOf(event.target.value) !== organizationOf(form.to) ? { to: "" } : {}) })}
      >
        <option value="">{f("chooseBranch")}</option>
        {(branches.data ?? [])
          .filter((row) => name === "from" || !form.from || (row.organization_id === organizationOf(form.from) && row.id !== form.from))
          .map((row) => <option key={String(row.id)} value={String(row.id)}>{text(row.name) || text(row.code)}</option>)}
      </select>
    </Field>
  );
  const entryProps = {
    ref: entryRef,
    id: "transfer-entry",
    value: entry,
    dir: "ltr" as const,
    autoComplete: "off",
    "aria-invalid": problem === "shipments" || undefined,
    "aria-describedby": problem === "shipments" ? "transfer-entry-note" : undefined,
    "data-testid": `${TEST_ID}-shipment-entry`,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setEntry(event.target.value),
  };

  return (
    <Screen narrow data-testid={`${TEST_ID}-ready`}>
      {head}
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate data-testid={`${TEST_ID}-form`}>
        {branches.error ? (
          <Notice tone="danger" role="alert" actions={<ActionButton size="sm" onClick={() => void branches.refetch()}>{f("retry")}</ActionButton>}>
            {formatUiError(branches.error, f("branchesFailed"))}
          </Notice>
        ) : null}
        <Card title={f("route")}>
          <div className="grid gap-4 sm:grid-cols-2">
            {branch("from")}
            {branch("to")}
            <Field htmlFor="transfer-leaves" label={t("leaves")} optional={f("optional")}>
              <input type="datetime-local" className={fieldClasses} value={form.leaves} onChange={(event) => set({ leaves: event.target.value })} data-testid={`${TEST_ID}-planned-dispatch-at`} />
            </Field>
            <Field htmlFor="transfer-arrives" label={t("arrives")} optional={f("optional")} error={problemFor("order")}>
              <input type="datetime-local" min={form.leaves || undefined} className={fieldClasses} value={form.arrives} onChange={(event) => set({ arrives: event.target.value })} data-testid={`${TEST_ID}-planned-receive-at`} />
            </Field>
            <Field htmlFor="transfer-number" label={f("number")} hint={f("numberHint")} error={problemFor("number")}>
              <input className={`${fieldClasses} font-mono`} dir="ltr" autoComplete="off" value={form.code} onChange={(event) => set({ code: event.target.value })} data-testid={`${TEST_ID}-transfer-code`} />
            </Field>
          </div>
        </Card>
        <Card
          title={f("shipments")}
          actions={
            <>
              <span className="text-ui-subtle" data-testid={`${TEST_ID}-shipment-count`}>{f("count", { count: shipments.length })}</span>
              <ActionButton size="sm" kind="quiet" onClick={() => setPasting(!pasting)}>{f(pasting ? "one" : "paste")}</ActionButton>
            </>
          }
        >
          <label htmlFor="transfer-entry" className="mb-1.5 block font-medium">{f(pasting ? "pasteLabel" : "scan")}</label>
          <div className="flex items-start gap-2">
            {pasting ? (
              <textarea {...entryProps} rows={6} className={`${fieldClasses} py-2 font-mono`} />
            ) : (
              <input
                {...entryProps}
                className={`${fieldClasses} font-mono`}
                enterKeyHint="done"
                onKeyDown={(event) => {
                  // A scanner ends each code with Enter: add it and keep scanning.
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  void add();
                }}
              />
            )}
            <ActionButton icon="plus" className="shrink-0" onClick={() => void add()} data-testid={`${TEST_ID}-shipment-add`}>{f("add")}</ActionButton>
          </div>
          {problem === "shipments" ? <p id="transfer-entry-note" role="alert" className="mt-1.5 text-[13px] text-ui-danger">{f("errors.shipments")}</p> : null}
          <div role="status" className="mt-3 empty:hidden">
            {pending ? <p className="text-ui-subtle">{f("adding")}</p> : null}
            {!pending && report.added ? <p className="text-ui-success">{f("added", { count: report.added })}</p> : null}
            {!pending && report.twice.length ? <p>{f("already", { list: report.twice.join(", ") })}</p> : null}
          </div>
          {report.missing.length ? (
            <Notice
              tone={report.failure ? "danger" : "warning"}
              role="alert"
              className="mt-3"
              actions={
                <ActionButton
                  size="sm"
                  onClick={() => {
                    setPasting(report.missing.length > 1);
                    setEntry(report.missing.join("\n"));
                    setReport(NOTHING);
                    window.setTimeout(() => entryRef.current?.focus());
                  }}
                >
                  {f("correct")}
                </ActionButton>
              }
            >
              <span className="break-words">{report.failure ? `${report.failure} ${report.missing.join(", ")}` : f("notFound", { list: report.missing.join(", ") })}</span>
            </Notice>
          ) : null}
          {shipments.length ? (
            <ul className="mt-3 max-h-96 divide-y divide-ui-border/60 overflow-y-auto border-t border-ui-border" aria-label={f("shipments")}>
              {shipments.map((shipment, index) => (
                <li key={shipment.id} className="flex items-center gap-3">
                  <span className="w-8 shrink-0 text-end font-mono text-[13px] text-ui-subtle">{format.number(shipments.length - index)}</span>
                  <bdi className="min-w-0 flex-1 truncate font-mono text-[13px]">{shipment.label}</bdi>
                  <ActionButton kind="quiet" size="sm" aria-label={f("remove", { name: shipment.label })} onClick={() => remove(shipment.id)}>
                    <Icon name="x" />
                  </ActionButton>
                </li>
              ))}
            </ul>
          ) : null}
        </Card>
        {error ? <Notice tone="danger" role="alert" data-testid={`${TEST_ID}-error`}>{error}</Notice> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <ActionLink href={back} data-testid={`${TEST_ID}-cancel`}>{f("cancel")}</ActionLink>
          <ActionButton type="submit" kind="main" busy={saving} data-testid={`${TEST_ID}-submit`}>{f("create")}</ActionButton>
        </div>
      </form>
    </Screen>
  );
}
