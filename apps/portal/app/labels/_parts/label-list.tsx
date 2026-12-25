"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { cn, formatUiError } from "@masarx/ui/client";
import { downloadBlob } from "../../../../../packages/ui/src/file-download";
import { ActionButton, ActionLink, Blank, Card, Facts, Notice, PageHead, Screen, Technical, type Tone } from "../../_kit";
import { useFormat, usePortal, Workbench, type Row } from "../../_kit/client";
import { collectLabels } from "./label-files";
import { useLoadedShipment, useShipment } from "./shipment-names";

export type LabelShow = "ready" | "making" | "failed";

const SHOWS: LabelShow[] = ["ready", "making", "failed"];
const JOB_STATUS: Record<Exclude<LabelShow, "ready">, string[]> = { making: ["pending", "in_progress"], failed: ["failed"] };
const TONES: Record<LabelShow, Tone> = { ready: "success", making: "info", failed: "danger" };

const text = (value: unknown) => (typeof value === "string" ? value : "");

export function LabelList({ show }: { show: LabelShow }) {
  const t = useTranslations("portal.labels");
  const kit = useTranslations("portal.kit");
  const { basePath, can, href } = usePortal();
  const format = useFormat();
  const loaded = useLoadedShipment();
  const [busy, setBusy] = React.useState<"print" | "download" | null>(null);
  const [notice, setNotice] = React.useState<{ tone: Tone; text: string } | null>(null);
  const ready = show === "ready";
  const canDownload = can("labels.download");
  const shipmentHref = (row: Row) => href(`/resources/shipments?id=${encodeURIComponent(text(row.shipment_id))}`);
  const status = { label: t(`shows.${show}`), tone: TONES[show] };

  const get = async (rows: Row[], action: "print" | "download") => {
    if (busy || !rows.length) return;
    // Opened inside the click, before the files arrive, so the browser does not block it.
    const page = action === "print" ? window.open("", "_blank") : null;
    if (page) page.document.title = t("preparing");
    setBusy(action);
    setNotice(null);
    try {
      const { file, count, failed } = await collectLabels(`${basePath}/api/resource-download`, "labels", rows.map((row) => text(row.id)));
      if (!file) {
        page?.close();
        setNotice({ tone: "danger", text: t("noneRead") });
        return;
      }
      if (page && !page.closed) {
        const url = URL.createObjectURL(file);
        page.location.href = url;
        window.setTimeout(() => URL.revokeObjectURL(url), 300_000);
      } else {
        downloadBlob(file, rows.length === 1 ? `${text(rows[0]!.barcode) || "label"}.pdf` : "labels.pdf");
      }
      if (failed) setNotice({ tone: "warning", text: t("someFailed", { count, failed }) });
      else setNotice({ tone: "success", text: t(page && !page.closed ? "opened" : "downloaded", { count }) });
    } catch (error) {
      page?.close();
      setNotice({ tone: "danger", text: formatUiError(error, t("failed")) });
    } finally {
      setBusy(null);
    }
  };

  if (!can("labels.read")) {
    return (
      <Screen>
        <PageHead title={t("title")} />
        <Card><Blank>{t("notAllowed")}</Blank></Card>
      </Screen>
    );
  }

  return (
    <Screen data-testid="portal-labels-ready">
      <PageHead title={t("title")} />
      <nav aria-label={t("which")} className="flex gap-1 overflow-x-auto border-b border-ui-border">
        {SHOWS.map((entry) => (
          <Link
            key={entry}
            href={href(entry === "ready" ? "/labels" : `/labels?show=${entry}`)}
            aria-current={entry === show ? "page" : undefined}
            className={cn(
              "inline-flex min-h-[44px] items-center whitespace-nowrap border-b-2 px-3 font-medium no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
              entry === show ? "border-ui-accent text-ui-ink" : "border-transparent text-ui-muted hover:text-ui-ink"
            )}
          >
            {t(`shows.${entry}`)}
          </Link>
        ))}
      </nav>
      <div aria-live="polite" className="empty:-mb-4">
        {busy ? <Notice icon="download">{t("preparing")}</Notice> : null}
        {notice && !busy ? (
          <Notice tone={notice.tone} icon={notice.tone === "success" ? "check" : "alert"} role={notice.tone === "danger" ? "alert" : undefined} data-testid="portal-labels-notice">
            {notice.text}
          </Notice>
        ) : null}
      </div>
      <Workbench
        id={ready ? "labels" : `labels-${show}`}
        label={`${t("title")}: ${t(`shows.${show}`)}`}
        source={
          ready
            ? { resource: "labels", searchKeys: ["barcode"], sort: { key: "generated_at", direction: "desc" } }
            : { resource: "label_jobs", filters: { status: JOB_STATUS[show] }, sort: { key: "scheduled_at", direction: "desc" } }
        }
        rowId={(row) => text(row.id)}
        title={(row) => text(row.barcode) || text(loaded(text(row.shipment_id))?.tracking_number) || t("label")}
        status={() => status}
        sub={(row) => <ShipmentCell id={text(row.shipment_id)} field={ready ? "recipient_label" : "tracking_number"} />}
        subEnd={(row) => format.dateTime(ready ? row.generated_at : row.created_at)}
        alert={() => show === "failed"}
        columns={[
          ready
            ? { key: "barcode", label: t("columns.number"), mono: true, sortable: true }
            : {
                key: "shipment_id",
                label: t("columns.number"),
                mono: true,
                value: (row) => text(loaded(text(row.shipment_id))?.tracking_number),
                cell: (row) => <ShipmentCell id={text(row.shipment_id)} field="tracking_number" fallback={t("label")} />,
              },
          {
            key: "recipient",
            label: t("columns.recipient"),
            value: (row) => text(loaded(text(row.shipment_id))?.recipient_label),
            cell: (row) => <ShipmentCell id={text(row.shipment_id)} field="recipient_label" />,
          },
          {
            key: "city",
            label: t("columns.city"),
            value: (row) => text(loaded(text(row.shipment_id))?.destination_city),
            cell: (row) => <ShipmentCell id={text(row.shipment_id)} field="destination_city" />,
          },
          ready
            ? { key: "generated_at", label: t("columns.made"), sortable: true, value: (row) => format.dateTime(row.generated_at), cell: (row) => <span className="whitespace-nowrap">{format.dateTime(row.generated_at)}</span> }
            : { key: "created_at", label: t("columns.asked"), sortable: true, value: (row) => format.dateTime(row.created_at), cell: (row) => <span className="whitespace-nowrap">{format.dateTime(row.created_at)}</span> },
        ]}
        bulk={
          ready && canDownload
            ? [
                { label: t("print"), icon: "tag", run: (rows) => void get(rows, "print") },
                { label: t("download"), icon: "download", run: (rows) => void get(rows, "download") },
              ]
            : []
        }
        panel={(row) => (
          <>
            <ShipmentFacts id={text(row.shipment_id)} />
            {ready ? (
              canDownload ? (
                <div className="flex gap-2 [&>*]:flex-1">
                  <ActionButton kind="main" icon="tag" busy={busy === "print"} disabled={Boolean(busy)} onClick={() => void get([row], "print")}>{t("print")}</ActionButton>
                  <ActionButton icon="download" busy={busy === "download"} disabled={Boolean(busy)} onClick={() => void get([row], "download")}>{t("download")}</ActionButton>
                </div>
              ) : (
                <p className="text-ui-muted">{t("noDownload")}</p>
              )
            ) : (
              <p className="text-ui-muted">{t(show === "failed" ? "failedNext" : "makingNext")}</p>
            )}
            <ActionLink href={shipmentHref(row)} kind="quiet" icon="package">{t("openShipment")}</ActionLink>
            {show === "failed" && text(row.error_reason) ? (
              <Technical label={kit("page.technical")}><p className="break-words py-2" dir="auto">{text(row.error_reason)}</p></Technical>
            ) : null}
          </>
        )}
        empty={t(`empty.${show}`)}
        testId="portal-labels-table"
      />
    </Screen>
  );
}

function ShipmentCell({ id, field, fallback = "" }: { id: string; field: string; fallback?: string }) {
  return <>{text(useShipment(id)?.[field]) || fallback}</>;
}

function ShipmentFacts({ id }: { id: string }) {
  const t = useTranslations("portal.labels.columns");
  const shipment = useShipment(id);
  const items = [
    { label: t("shipment"), value: text(shipment?.tracking_number), mono: true },
    { label: t("recipient"), value: text(shipment?.recipient_label) },
    { label: t("city"), value: text(shipment?.destination_city) },
    { label: t("reference"), value: text(shipment?.client_reference_number), mono: true },
  ].filter((item) => item.value);
  return items.length ? <Facts items={items} /> : null;
}
