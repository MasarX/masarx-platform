"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { UiShipmentPodAsset, UiShipmentTimelineEvent } from "@masarx/api";
import { cn } from "@masarx/ui/client";
import {
  ActionButton,
  Card,
  Chip,
  Icon,
  Notice,
  Technical,
} from "../../../_kit";
import { useFormat, usePortal, useShipmentStatus } from "../../../_kit/client";
import { labelUrl, saveLabels } from "./label-files";
import type { Side } from "./shipment-data";
import { latestNote, noteOf, splitHistory } from "./shipment-history";

type Rows = Record<string, unknown>[];
const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
const words = (value: string) => value.replace(/[_.]+/g, " ").trim();
const link =
  "rounded text-ui-accent underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent";

export function SkeletonCard() {
  const t = useTranslations("portal.kit.list");
  return (
    <Card role="status" aria-label={t("loading")}>
      {[60, 80, 45].map((width) => (
        <span
          key={width}
          className="my-3 block h-3 rounded bg-ui-highlight motion-safe:animate-pulse"
          style={{ width: `${width}%` }}
        />
      ))}
    </Card>
  );
}

function PartFailed({ children }: { children: React.ReactNode }) {
  const t = useTranslations("portal.kit.list");
  const router = useRouter();
  const [busy, start] = React.useTransition();
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 text-ui-muted"
    >
      <span className="flex-1">{children}</span>
      <ActionButton
        size="sm"
        icon="refresh"
        busy={busy}
        onClick={() => start(() => router.refresh())}
      >
        {t("retry")}
      </ActionButton>
    </div>
  );
}

function useEventLabel() {
  const own = useTranslations("portal.shipment.events");
  const shared = useTranslations("ui.shipmentResource.timelineEventType");
  const status = useShipmentStatus();
  return (event: UiShipmentTimelineEvent) => {
    const reached = text(event.metadata?.canonical_status);
    if (reached) return status(reached).label;
    const key = event.event_type.replace(/^shipment_action\./, "");
    if (own.has(key)) return own(key);
    return shared.has(key) ? shared(key) : words(key);
  };
}

/** The latest thing that happened, in the words the driver or branch wrote. */
export function LatestUpdate({
  history,
}: {
  history: Side<UiShipmentTimelineEvent[]>;
}) {
  const t = useTranslations("portal.shipment");
  const format = useFormat();
  const label = useEventLabel();
  const arabic = useLocale() === "ar";
  const latest = latestNote(history.data);
  if (!latest) return null;
  const note = noteOf(latest);
  // Notes keep the language they were written in, so an Arabic page leads with its own words for the event.
  const foreign =
    arabic && Boolean(note) && !/\p{Script=Arabic}/u.test(note);
  return (
    <div>
      <p className="text-lg font-semibold leading-snug">
        <bdi className="inline-block max-w-full align-top">{foreign || !note ? label(latest) : note}</bdi>
      </p>
      {foreign ? (
        <p>
          <bdi lang="en" className="inline-block max-w-full align-top">{note}</bdi>
        </p>
      ) : null}
      <p className="mt-0.5 text-ui-muted">
        {t("updated", { time: format.dateTime(latest.event_time) })}
      </p>
    </div>
  );
}

const FIRST = 8;

export function HistoryCard({
  history,
}: {
  history: Side<UiShipmentTimelineEvent[]>;
}) {
  const t = useTranslations("portal.shipment");
  const actor = useTranslations("portal.shipment.actors");
  const format = useFormat();
  const label = useEventLabel();
  const { can, href } = usePortal();
  const [all, setAll] = React.useState(false);
  const { main, system } = splitHistory(history.data);
  const shown = all ? main : main.slice(0, FIRST);
  const who = (event: UiShipmentTimelineEvent) => {
    const key = text(event.actor).toLowerCase();
    if (
      !key ||
      event.event_source === "outbound_communication" ||
      /^[0-9a-f-]{36}$/.test(key)
    )
      return "";
    return actor.has(key) ? actor(key) : words(text(event.actor));
  };
  const trace = (event: UiShipmentTimelineEvent, index: number) =>
    can("audit_log.read") && event.correlation_id ? (
      <Link
        className={cn(link, "inline-flex min-h-[24px] items-center")}
        href={href(
          `/observability/trace/${encodeURIComponent(event.correlation_id)}`,
        )}
        data-testid={`portal-resource-shipment-timeline-trace-${index}`}
      >
        {t("trace")}
      </Link>
    ) : null;

  return (
    <>
      <Card
        title={t("history")}
        data-testid="portal-resource-shipment-timeline"
      >
        {history.failed ? (
          <PartFailed>{t("historyFailed")}</PartFailed>
        ) : main.length ? (
          <ol>
            {shown.map((event, index) => {
              const note = noteOf(event);
              const by = who(event);
              return (
                <li
                  key={`${event.event_id}-${index}`}
                  className="relative ps-6 pb-4 last:pb-0"
                  data-testid={`portal-resource-shipment-timeline-event-${index}`}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "absolute start-0 top-1.5 h-2.5 w-2.5 rounded-full",
                      index ? "bg-ui-border-strong" : "bg-ui-accent",
                    )}
                  />
                  {index < shown.length - 1 ? (
                    <span
                      aria-hidden
                      className="absolute bottom-0 start-1 top-5 w-0.5 bg-ui-border"
                    />
                  ) : null}
                  <div className={index ? undefined : "font-semibold"}>
                    {label(event)}
                  </div>
                  {note ? (
                    <div className="text-ui-muted">
                      <bdi>{note}</bdi>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap gap-x-2 text-[13px] text-ui-subtle">
                    <bdi>{format.dateTime(event.event_time)}</bdi>
                    {by ? <bdi>{by}</bdi> : null}
                    {trace(event, index)}
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="text-ui-muted">{t("historyEmpty")}</p>
        )}
        {main.length > FIRST ? (
          <ActionButton
            kind="quiet"
            size="sm"
            className="mt-2"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {all ? t("showLess") : t("showAll", { count: main.length })}
          </ActionButton>
        ) : null}
      </Card>
      {system.length ? (
        <Technical label={t("system", { count: system.length })}>
          <ul className="divide-y divide-ui-border/60">
            {system.map((event, index) => (
              <li key={`${event.event_id}-${index}`} className="py-2">
                <div className="break-words">
                  {label(event)}{" "}
                  <span className="text-ui-subtle">
                    {words(text(event.status))}
                  </span>
                </div>
                {noteOf(event) ? (
                  <div className="text-ui-muted">
                    <bdi>{noteOf(event)}</bdi>
                  </div>
                ) : null}
                <div className="flex flex-wrap gap-x-2 text-[13px] text-ui-subtle">
                  <bdi>{format.dateTime(event.event_time)}</bdi>
                  {event.actor ? (
                    <bdi className="break-all">{words(event.actor)}</bdi>
                  ) : null}
                  {trace(event, main.length + index)}
                </div>
              </li>
            ))}
          </ul>
        </Technical>
      ) : null}
    </>
  );
}

export function ProofCard({
  id,
  proof,
}: {
  id: string;
  proof: Side<UiShipmentPodAsset[]>;
}) {
  const t = useTranslations("portal.shipment");
  if (!proof.failed && !proof.data.length) return null;
  return (
    <Card title={t("proof")} data-testid="portal-resource-shipment-pod-assets">
      {proof.failed ? (
        <PartFailed>{t("proofFailed")}</PartFailed>
      ) : (
        <ul
          className="grid grid-cols-2 gap-3 sm:grid-cols-3"
          data-evidence-mask="record-id"
        >
          {proof.data.map((asset, index) => (
            <li
              key={asset.artifact_id}
              data-testid={`portal-resource-shipment-pod-asset-${index}`}
            >
              <ProofFile id={id} asset={asset} index={index} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function ProofFile({
  id,
  asset,
  index,
}: {
  id: string;
  asset: UiShipmentPodAsset;
  index: number;
}) {
  const t = useTranslations("portal.shipment");
  const format = useFormat();
  const { basePath } = usePortal();
  const kind = text(asset.asset_kind);
  const name = t.has(`proofKinds.${kind}`)
    ? t(`proofKinds.${kind}`)
    : text(asset.label) || t("proofKinds.file");
  const query = new URLSearchParams({
    resource: "shipment_pod_asset",
    id: asset.artifact_id,
    shipment_id: asset.shipment_id || id,
  });
  const file = `${basePath}/api/resource-download?${query}`;
  const [preview, setPreview] = React.useState(
    text(asset.mime_type).startsWith("image/"),
  );
  return (
    <a
      href={file}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={`portal-resource-shipment-pod-asset-link-${index}`}
      className="block overflow-hidden rounded-xl border border-ui-border text-ui-ink no-underline hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
    >
      {preview ? (
        // eslint-disable-next-line @next/next/no-img-element -- a private file behind the signed download route
        <img
          // The image may already have failed before the page could listen for it.
          ref={(image) => {
            if (image?.complete && !image.naturalWidth) setPreview(false);
          }}
          src={file}
          alt=""
          loading="lazy"
          onError={() => setPreview(false)}
          className="aspect-[4/3] w-full bg-ui-highlight object-cover"
        />
      ) : (
        <span className="flex aspect-[4/3] items-center justify-center bg-ui-highlight text-ui-subtle">
          <Icon name="download" size={22} />
        </span>
      )}
      <span className="block px-3 py-2">
        <span className="block font-medium">
          {name}
          <span className="sr-only"> {t("newTab")}</span>
        </span>
        {asset.file_name ? (
          <bdi className="block truncate text-[13px] text-ui-subtle">
            {asset.file_name}
          </bdi>
        ) : null}
        <bdi className="block text-[13px] text-ui-subtle">
          {format.dateTime(asset.created_at)}
        </bdi>
      </span>
    </a>
  );
}

export function ContentsCards({
  boxes,
  references: every,
  labels,
  shown,
}: {
  boxes: Side<Rows>;
  references: Side<Rows>;
  labels: Side<Rows>;
  /** The reference the page already shows; the card lists the others. */
  shown: string;
}) {
  const references = {
    ...every,
    data: every.data.filter((entry) => text(entry.reference_value) !== shown),
  };
  const t = useTranslations("portal.shipment");
  const format = useFormat();
  const status = useShipmentStatus();
  const { can } = usePortal();
  const named = (group: string, value: unknown) =>
    t.has(`${group}.${text(value)}`)
      ? t(`${group}.${text(value)}`)
      : words(text(value));
  const size = (box: Record<string, unknown>) => {
    const sides = [box.length_cm, box.width_cm, box.height_cm];
    return [
      box.weight_kg != null
        ? t("boxWeight", { kg: format.number(box.weight_kg) })
        : "",
      sides.every((value) => value != null)
        ? t("boxSize", {
            size: sides.map((value) => format.number(value)).join(" × "),
          })
        : "",
    ].filter(Boolean);
  };
  const list = "divide-y divide-ui-border/60";
  return (
    <>
      {boxes.failed || boxes.data.length ? (
        <Card
          title={t("boxes")}
          data-testid="portal-resource-boxes"
          data-evidence-mask="record-id"
        >
          {boxes.failed ? (
            <PartFailed>{t("boxesFailed")}</PartFailed>
          ) : (
            <ul className={list}>
              {[...boxes.data]
                .sort((a, b) => Number(a.box_number) - Number(b.box_number))
                .map((box) => (
                  <li
                    key={String(box.id)}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0"
                  >
                    <span className="font-medium">
                      {t("box", { number: String(box.box_number ?? "") })}
                    </span>
                    <bdi className="min-w-0 break-all font-mono text-[13px] text-ui-muted">
                      {text(box.barcode)}
                    </bdi>
                    {size(box).map((part) => (
                      <span key={part} className="text-ui-muted">
                        <bdi>{part}</bdi>
                      </span>
                    ))}
                    {text(box.contents_description) ? (
                      <bdi className="text-ui-muted">
                        {text(box.contents_description)}
                      </bdi>
                    ) : null}
                    {box.fragile === true ? (
                      <Chip tone="warning">{t("fragile")}</Chip>
                    ) : null}
                    {box.hazmat === true ? (
                      <Chip tone="danger">{t("hazmat")}</Chip>
                    ) : null}
                    {text(box.status) ? (
                      <span className="ms-auto text-[13px] text-ui-subtle">
                        {status(box.status).label}
                      </span>
                    ) : null}
                  </li>
                ))}
            </ul>
          )}
        </Card>
      ) : null}
      {references.failed || references.data.length ? (
        <Card
          title={t("references")}
          data-testid="portal-resource-references"
          data-evidence-mask="record-id"
        >
          {references.failed ? (
            <PartFailed>{t("referencesFailed")}</PartFailed>
          ) : (
            <ul className={list}>
              {references.data.map((entry) => (
                <li
                  key={String(entry.id)}
                  className="flex flex-wrap gap-x-3 py-2 first:pt-0 last:pb-0"
                >
                  <span className="flex-1 text-ui-subtle">
                    {named("referenceTypes", entry.reference_type)}
                  </span>
                  <bdi className="break-all font-mono text-[13px]">
                    {text(entry.reference_value)}
                  </bdi>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
      {labels.failed || labels.data.length ? (
        <Card title={t("labels")} data-testid="portal-resource-labels">
          {labels.failed ? (
            <PartFailed>{t("labelsFailed")}</PartFailed>
          ) : (
            <ul className={list}>
              {labels.data.map((label) => (
                <li
                  key={String(label.id)}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 first:pt-0 last:pb-0"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">
                      {named("labelTypes", label.label_type)}
                    </span>
                    <span className="block text-[13px] text-ui-subtle">
                      {format.dateTime(label.generated_at ?? label.created_at)}
                      {" · "}
                      {t("printed", { count: Number(label.print_count) || 0 })}
                    </span>
                  </span>
                  {can("labels.download") ? (
                    <SaveLabel id={String(label.id)} />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
    </>
  );
}

function SaveLabel({ id }: { id: string }) {
  const t = useTranslations("portal.shipment");
  const { basePath } = usePortal();
  const [state, setState] = React.useState<"idle" | "busy" | "done" | "failed">(
    "idle",
  );
  const save = async () => {
    setState("busy");
    const { saved } = await saveLabels([id], basePath).catch(() => ({
      saved: 0,
    }));
    setState(saved ? "done" : "failed");
  };
  return (
    <>
      <ActionButton
        size="sm"
        icon="download"
        busy={state === "busy"}
        onClick={() => void save()}
      >
        {t("download")}
      </ActionButton>
      <span
        role="status"
        className={cn(
          "basis-full text-[13px] empty:hidden",
          state === "failed" ? "text-ui-danger" : "sr-only",
        )}
      >
        {state === "failed"
          ? t("labelFailed")
          : state === "done"
            ? t("downloaded")
            : ""}
      </span>
    </>
  );
}

/** Opens the label in a new tab, ready to print. The tab opens on the click itself so browsers do not block it. */
export function PrintLabel({ labels }: { labels: Side<Rows> }) {
  const t = useTranslations("portal.shipment");
  const { can, basePath } = usePortal();
  const [state, setState] = React.useState<"idle" | "busy" | "failed">("idle");
  const label = [...labels.data].sort((a, b) =>
    String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")),
  )[0];
  if (!label || !can("labels.download")) return null;
  const print = async () => {
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    setState("busy");
    try {
      const url = await labelUrl(String(label.id), basePath);
      if (tab) tab.location.replace(url);
      else window.location.assign(url);
      setState("idle");
    } catch {
      tab?.close();
      setState("failed");
    }
  };
  return (
    <>
      <ActionButton
        icon="print"
        busy={state === "busy"}
        onClick={() => void print()}
        data-testid="portal-shipment-print-label"
      >
        {t("print")}
      </ActionButton>
      {state === "failed" ? (
        <Notice role="alert" tone="danger" className="order-last basis-full">
          {t("labelFailed")}
        </Notice>
      ) : null}
    </>
  );
}
