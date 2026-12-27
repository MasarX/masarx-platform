"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn, formatUiError } from "@masarx/ui/client";
import { resolveShipmentOperatorHandoffHref, type TrackingOperatorHandoff } from "../../../../../packages/ui/src/tracking-config";
import { ActionButton, ActionLink, Blank, Card, Chip, Field, fieldClasses, Notice, PageHead, Screen, shipmentTone } from "../../_kit";
import { useFormat, usePortal, useShipmentStatus } from "../../_kit/client";
import { inTypedOrder, latestUpdate, MAX_NUMBERS, readNumbers, stepOf, unmatched, type FoundRow } from "./lookup";

type Lookup = { resource: string; filterKey: string };

const testId = "portal-tracking";
/** The last event needs one read per shipment, so a long paste shows status and day only. */
const LATEST_FOR = 10;
/** Numbers repeated back in the line above the results. */
const SHOWN = 3;
const STEPS = ["created", "picked", "moving", "delivered"] as const;
const ENDED = new Set(["delivered", "cancelled", "returned", "return_to_origin"]);

async function find({ resource, filterKey }: Lookup, numbers: string[]) {
  const ui = createUiClient();
  const read = (value: string[]) =>
    ui.listResource(resource, { type: "group", op: "and", rules: [{ type: "rule", key: filterKey, op: "eq", value: value.length === 1 ? value[0] : value }] }, 100);
  const answer = await read(numbers);
  const rows = (answer.items ?? []) as FoundRow[];
  let missing = unmatched(numbers, rows);
  // A shipment can also be known by another reference that the list does not show; ask one by one for those only.
  const unexplained = rows.length > numbers.length - missing.length;
  if (missing.length && unexplained && numbers.length > 1) {
    const found = await Promise.all(missing.map(async (number) => ((await read([number])).items ?? []).length > 0));
    missing = missing.filter((_, index) => !found[index]);
  } else if (missing.length && unexplained) {
    missing = [];
  }
  return { rows: inTypedOrder(numbers, rows), missing, more: Math.max(0, (answer.total ?? rows.length) - rows.length) };
}

export function TrackShipments({ lookup, initial, signedIn, handoff, consoleUrl }: { lookup: Lookup | null; initial: string; signedIn: boolean; handoff: TrackingOperatorHandoff | null; consoleUrl?: string }) {
  const t = useTranslations("portal.track");
  const kit = useTranslations("portal.kit.list");
  const { href } = usePortal();
  const [text, setText] = React.useState(() => readNumbers(initial).join("\n"));
  const [numbers, setNumbers] = React.useState(() => readNumbers(initial).slice(0, MAX_NUMBERS));
  const [error, setError] = React.useState<string | null>(null);
  const input = React.useRef<HTMLTextAreaElement>(null);
  const typed = readNumbers(text).length;

  const result = useQuery({
    queryKey: ["portal-track", lookup, numbers],
    enabled: Boolean(lookup) && signedIn && numbers.length > 0,
    queryFn: () => find(lookup!, numbers),
  });

  const show = (next: string[]) => {
    setNumbers(next);
    const query = next.length ? `?tracking=${encodeURIComponent(next.join(","))}` : "";
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${query}`);
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const next = readNumbers(text);
    if (!next.length || next.length > MAX_NUMBERS) {
      setError(next.length ? t("tooMany", { max: MAX_NUMBERS, count: next.length }) : t("enterOne"));
      input.current?.focus();
      return;
    }
    setError(null);
    if (next.join() === numbers.join()) void result.refetch();
    show(next);
  };
  const clear = () => {
    setText("");
    setError(null);
    show([]);
    input.current?.focus();
  };

  if (!lookup) {
    return (
      <Screen narrow>
        <PageHead title={t("title")} />
        <Card data-testid={`${testId}-error`}>
          <Blank action={<ActionButton icon="refresh" onClick={() => window.location.reload()}>{kit("retry")}</ActionButton>}>
            <p role="alert">{t("unavailable")}</p>
          </Blank>
        </Card>
      </Screen>
    );
  }

  const data = result.data;
  let answer: React.ReactNode = null;
  if (!numbers.length) answer = null;
  else if (!signedIn) {
    answer = (
      <Card data-testid={`${testId}-signin`}>
        <Blank action={<ActionLink href={href("/")} icon="user">{t("signIn")}</ActionLink>}>{t("signInFirst")}</Blank>
      </Card>
    );
  } else if (result.isPending) {
    answer = (
      <div role="status" aria-label={kit("loading")} className="flex flex-col gap-4">
        {numbers.slice(0, 3).map((number) => (
          <div key={number} className="h-36 rounded-2xl border border-ui-border bg-ui-surface motion-safe:animate-pulse" />
        ))}
      </div>
    );
  } else if (result.error) {
    answer = (
      <Card data-testid={`${testId}-results-error`}>
        <Blank action={<ActionButton icon="refresh" onClick={() => void result.refetch()}>{kit("retry")}</ActionButton>}>
          <p role="alert">{formatUiError(result.error, t("failed"))}</p>
        </Blank>
      </Card>
    );
  } else if (data) {
    answer = (
      <div className="flex flex-col gap-4" data-testid={`${testId}-results-ready`} aria-busy={result.isFetching || undefined}>
        {data.missing.length ? (
          <Notice tone="warning" data-testid={`${testId}-missing`}>
            <span className="font-medium">{t("missing", { count: data.missing.length })}</span>{" "}
            <bdi className="break-words font-mono" data-evidence-mask="record-id">{data.missing.join(t("comma"))}</bdi>
          </Notice>
        ) : null}
        <ul className="flex flex-col gap-4">
          {data.rows.map((row) => (
            <li key={String(row.id)}>
              <Result row={row} latest={data.rows.length <= LATEST_FOR} consoleHref={handoff ? resolveShipmentOperatorHandoffHref(handoff, row, consoleUrl) : null} />
            </li>
          ))}
        </ul>
        {data.more ? <p className="text-ui-muted">{t("more", { count: data.more })}</p> : null}
      </div>
    );
  }

  return (
    <Screen narrow data-testid={`${testId}-ready`}>
      <PageHead title={t("title")} />
      <Card>
        <form onSubmit={submit} data-testid={`${testId}-form`} className="flex flex-col gap-3" noValidate>
          <Field htmlFor="track-numbers" label={t("numbers", { max: MAX_NUMBERS })} hint={typed > 1 ? t("count", { count: typed }) : t("hint")} error={error}>
            <textarea
              ref={input}
              name="tracking"
              rows={3}
              dir="ltr"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setError(null);
              }}
              onKeyDown={(event) => {
                // One number and Enter searches, as a scanner does; Shift+Enter or a list keeps adding lines.
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && typed === 1 && !text.includes("\n")) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              className={cn(fieldClasses, "py-2.5 font-mono rtl:text-end")}
              data-testid={`${testId}-input`}
            />
          </Field>
          <div className="flex gap-2">
            <ActionButton type="submit" kind="main" icon="search" busy={result.isFetching} className="max-md:flex-1" data-testid={`${testId}-submit`}>{t("track")}</ActionButton>
            {text || numbers.length ? <ActionButton onClick={clear} className="max-md:flex-1" data-testid={`${testId}-clear`}>{t("clear")}</ActionButton> : null}
          </div>
        </form>
      </Card>
      <p role="status" className="break-words text-[13px] text-ui-subtle empty:-mb-4" data-testid={`${testId}-query-readback`}>
        {data && numbers.length ? t("readback", { count: data.rows.length + data.more, numbers: numbers.slice(0, SHOWN).join(t("comma")) + (numbers.length > SHOWN ? "…" : "") }) : null}
      </p>
      {answer}
    </Screen>
  );
}

function Result({ row, latest, consoleHref }: { row: FoundRow; latest: boolean; consoleHref: string | null }) {
  const t = useTranslations("portal.track");
  const format = useFormat();
  const shipmentStatus = useShipmentStatus();
  const { can, href, scopeType } = usePortal();
  const id = String(row.id ?? "");
  const status = shipmentStatus(row.status);
  const step = stepOf(row.status);
  const card = `${testId}-one-match`;
  const reference = String(row.client_reference_number ?? "");
  const ended = ENDED.has(String(row.status ?? ""));
  const due = format.window(row.promised_window_start_at, row.promised_window_end_at) || format.day(row.promised_delivery_date);
  const timeline = useQuery({
    queryKey: ["portal-track", "timeline", id],
    enabled: latest && Boolean(id),
    queryFn: () => createUiClient().getShipmentTimeline(id),
  });
  const update = latestUpdate(timeline.data?.timeline_events);
  const updateWords = update ? (update.status ? shipmentStatus(update.status).label : t.has(`events.${update.type}`) ? t(`events.${update.type}`) : "") : "";
  const canChange = !ended && (((scopeType === "client" || scopeType === "sender") && can("customer_shipment_changes.request")) || can("shipments.write"));

  return (
    <article className="rounded-2xl border border-ui-border bg-ui-surface p-4" data-testid={card} aria-labelledby={`track-${id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={`track-${id}`} className="min-w-0 break-all font-mono text-[15px] font-semibold" data-evidence-mask="record-id">
          <bdi>{String(row.tracking_number ?? reference)}</bdi>
        </h2>
        {reference && row.tracking_number ? <span className="font-mono text-[13px] text-ui-subtle" data-evidence-mask="record-id"><bdi>{reference}</bdi></span> : null}
        <span className="ms-auto" data-testid={`${card}-status`}><Chip tone={status.tone}>{status.label}</Chip></span>
      </div>

      {step === null ? null : (
        <ol className="mt-4 grid grid-cols-4 gap-1.5" aria-label={t("progress")} data-testid={`${card}-status-stepper`}>
          {STEPS.map((key, index) => {
            const reached = index <= step;
            const trouble = index === step && shipmentTone(row.status) === "danger";
            return (
              <li key={key} aria-current={index === step ? "step" : undefined} className={cn("text-[13px]", index === step ? "font-semibold" : reached ? "" : "text-ui-subtle")}>
                <span aria-hidden className={cn("mb-2 block h-1 rounded-full", trouble ? "bg-ui-danger" : reached ? "bg-ui-accent" : "bg-ui-border-strong")} />
                {t(`steps.${key}`)}
              </li>
            );
          })}
        </ol>
      )}

      <dl className="mt-4 flex flex-wrap gap-x-8 gap-y-2">
        {update && updateWords ? (
          <div data-testid={`${card}-last-update`}>
            <dt className="text-[13px] text-ui-subtle">{t("lastUpdate")}</dt>
            <dd>{updateWords} <bdi className="text-ui-muted">{format.dateTime(update.time)}</bdi></dd>
          </div>
        ) : null}
        {due ? (
          <div data-testid={`${card}-delivery`}>
            <dt className="text-[13px] text-ui-subtle">{t("due")}</dt>
            <dd><bdi>{due}</bdi></dd>
          </div>
        ) : null}
      </dl>

      <div className="mt-4 flex flex-wrap gap-2">
        <ActionLink size="sm" href={href(`/resources/shipments?id=${encodeURIComponent(id)}`)} data-testid={`${card}-open`} aria-label={t("openNumber", { number: String(row.tracking_number ?? reference) })}>
          {t("open")}
        </ActionLink>
        {canChange ? (
          <ActionLink size="sm" kind="quiet" href={href(`/resources/shipments/change?id=${encodeURIComponent(id)}`)} data-testid={`${card}-change`}>{t("change")}</ActionLink>
        ) : null}
        {consoleHref ? <a className="inline-flex min-h-[44px] items-center rounded-[var(--ui-radius-control)] px-3 font-semibold hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent md:min-h-[32px]" href={consoleHref} data-testid={`${card}-console`}>{t("openConsole")}</a> : null}
      </div>
    </article>
  );
}
