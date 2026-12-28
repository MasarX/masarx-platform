"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { cn, ErrorBoundary } from "@masarx/ui/client";
import type { DraftRow } from "../../../../../../packages/ui/src/label-designer/types";
import type { LabelDesignerState } from "../../../../../../packages/ui/src/label-designer/use-label-designer-store";
import { AssetDropzone } from "../../../../../../packages/ui/src/label-designer/asset-dropzone";
import {
  isDraftStatus,
  parseJsonObject,
} from "../../../../../../packages/ui/src/label-designer/utils";
import { ActionButton, Chip, Field, fieldClasses, Notice } from "../../../_kit";
import { useFormat } from "../../../_kit/client";

const PdfPreview = React.lazy(() =>
  import("../../../../../../packages/ui/src/label-designer/pdf-preview").then(
    (module) => ({ default: module.PdfPreview }),
  ),
);

/** Every design for the chosen client: what is in use now, drafts, and past versions. */
export function DesignList({
  drafts,
  selected,
  disabled,
  typeName,
  onChoose,
  testId,
}: {
  drafts: DraftRow[];
  selected: string;
  disabled: boolean;
  typeName: (type: string) => string;
  onChoose: (id: string) => void;
  testId: string;
}) {
  const t = useTranslations("portal.designer");
  const format = useFormat();
  const row = (
    id: string,
    name: string,
    note: string,
    chip: React.ReactNode,
  ) => (
    <li key={id || "now"}>
      <button
        type="button"
        disabled={disabled}
        aria-current={selected === id ? "true" : undefined}
        onClick={() => {
          if (selected !== id) onChoose(id);
        }}
        className={cn(
          "flex min-h-[48px] w-full items-center gap-2 rounded-[var(--ui-radius-control)] px-2 py-1.5 text-start hover:bg-ui-highlight focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
          selected === id && "bg-ui-accent-soft text-ui-accent-soft-ink",
        )}
      >
        <span className="min-w-0 flex-1">
          <bdi className="block truncate font-medium">{name}</bdi>
          <span className="block text-xs opacity-80">{note}</span>
        </span>
        {chip}
      </button>
    </li>
  );
  return (
    <div data-testid={testId}>
      <h2 className="mb-1 font-semibold">{t("panels.designs")}</h2>
      <ul className="-mx-2 space-y-0.5">
        {row("", t("inUseNow"), t("inUseNote"), null)}
        {drafts.map((draft) =>
          row(
            draft.id,
            draft.draft_name || typeName(draft.label_type),
            [
              typeName(draft.label_type),
              format.dateTime(draft.published_at ?? draft.updated_at),
            ]
              .filter(Boolean)
              .join(" · "),
            <Chip tone={isDraftStatus(draft.status) ? "info" : "neutral"}>
              {t.has(`status.${draft.status}`)
                ? t(`status.${draft.status}`)
                : draft.status}
            </Chip>,
          ),
        )}
      </ul>
      {drafts.length === 0 ? (
        <p className="mt-2 text-[13px] text-ui-muted">{t("noDesigns")}</p>
      ) : null}
    </div>
  );
}

export function TryIt({
  state,
  prefix,
  unsaved,
  onShipment,
  onBox,
  onPreview,
  onSample,
}: {
  state: LabelDesignerState;
  prefix: string;
  unsaved: boolean;
  onShipment: (id: string) => void;
  onBox: (id: string) => void;
  onPreview: () => void;
  onSample: () => void;
}) {
  const t = useTranslations("portal.designer.try");
  const busy = Boolean(state.busyAction);
  const pdf = React.useMemo(() => {
    const value = parseJsonObject(state.previewResponseJson || "{}").pdf_base64;
    return typeof value === "string" ? value : "";
  }, [state.previewResponseJson]);
  return (
    <>
      <Field
        label={t("shipment")}
        htmlFor={`${prefix}-shipment`}
        hint={
          state.shipmentsRefused
            ? t("refused")
            : state.shipments.length === 0
              ? t("noShipments")
              : undefined
        }
      >
        <select
          value={state.selectedShipmentId}
          disabled={state.shipmentsRefused || busy}
          onChange={(event) => onShipment(event.target.value)}
          className={fieldClasses}
          data-testid={`${prefix}-shipment`}
        >
          <option value="">{t("pick")}</option>
          {state.shipments.map((shipment) => (
            <option key={shipment.id} value={shipment.id}>
              {shipment.label.split(" • ")[0]}
            </option>
          ))}
        </select>
      </Field>
      {state.shipmentBoxes.length > 1 ? (
        <Field label={t("box")} htmlFor={`${prefix}-shipment-box`}>
          <select
            value={state.selectedShipmentBoxId}
            disabled={busy}
            onChange={(event) => onBox(event.target.value)}
            className={fieldClasses}
            data-testid={`${prefix}-shipment-box`}
          >
            <option value="">{t("firstBox")}</option>
            {state.shipmentBoxes.map((box) => (
              <option key={box.id} value={box.id}>
                {box.label}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      <ActionButton
        icon="tag"
        busy={state.busyAction === "preview"}
        disabled={busy || !state.selectedDraftId || !state.selectedShipmentId}
        onClick={onPreview}
        data-testid={`${prefix}-preview`}
      >
        {t("show")}
      </ActionButton>
      {!state.selectedDraftId ? (
        <p className="text-[13px] text-ui-muted">{t("needsDraft")}</p>
      ) : unsaved ? (
        <p className="text-[13px] text-ui-muted">{t("savedOnly")}</p>
      ) : null}
      {pdf ? (
        <ErrorBoundary
          resetKey={pdf}
          fallback={<Notice tone="danger" role="alert">{t("cannotOpen")}</Notice>}
        >
          <React.Suspense
            fallback={
              <p role="status" className="text-ui-muted">
                {t("opening")}
              </p>
            }
          >
            <PdfPreview pdfBase64={pdf} testIdPrefix={`${prefix}-pdf`} />
          </React.Suspense>
        </ErrorBoundary>
      ) : null}
      <div className="border-t border-ui-border/60 pt-3">
        <ActionButton
          kind="quiet"
          size="sm"
          busy={state.busyAction === "sample"}
          disabled={busy || !state.selectedShipmentId}
          onClick={onSample}
          data-testid={`${prefix}-load-sample`}
        >
          {t("data")}
        </ActionButton>
        {state.samplePayloadJson ? (
          <pre
            dir="ltr"
            tabIndex={0}
            role="region"
            aria-label={t("data")}
            className="mt-2 max-h-64 overflow-auto rounded-lg border border-ui-border bg-ui-highlight/40 p-3 text-start text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
            data-testid={`${prefix}-sample-payload`}
          >
            {state.samplePayloadJson}
          </pre>
        ) : null}
      </div>
    </>
  );
}

export function Images({
  state,
  prefix,
  canWrite,
  shared,
  onRetry,
  onUpload,
  onOpen,
  onDelete,
}: {
  state: LabelDesignerState;
  prefix: string;
  canWrite: boolean;
  /** The images are the organization's: this person places them on a design but cannot change them. */
  shared: boolean;
  onRetry: () => void;
  onUpload: (files: File[]) => void;
  onOpen: (path: string) => void;
  onDelete: (path: string, name: string) => void;
}) {
  const t = useTranslations("portal.designer.images");
  const busy = Boolean(state.busyAction);
  // A failed read is not an empty shelf: uploads wait until the service answers.
  if (state.assetsError) {
    return (
      <Notice
        tone="warning"
        role="status"
        data-testid={`${prefix}-assets-error`}
        actions={
          <ActionButton size="sm" icon="refresh" onClick={onRetry}>
            {t("retry")}
          </ActionButton>
        }
      >
        <p className="font-medium">{t("unavailable")}</p>
        <p>{t("unavailableNext")}</p>
      </Notice>
    );
  }
  return (
    <>
      {canWrite ? (
        <AssetDropzone
          disabled={busy}
          testIdPrefix={`${prefix}-dropzone`}
          onFiles={onUpload}
        />
      ) : shared ? (
        <p
          className="text-[13px] text-ui-muted"
          data-testid={`${prefix}-assets-shared`}
        >
          {t("shared")}
        </p>
      ) : null}
      {state.assets.length === 0 ? (
        <p className="text-ui-muted">{t("none")}</p>
      ) : (
        <ul
          className="divide-y divide-ui-border/60"
          data-testid={`${prefix}-assets-list`}
        >
          {state.assets.map((asset) => (
            <li key={asset.path} className="flex items-center gap-1 py-1.5">
              <bdi className="min-w-0 flex-1 truncate" title={asset.name}>
                {asset.name}
              </bdi>
              <ActionButton
                kind="quiet"
                size="sm"
                disabled={busy}
                aria-label={t("openNamed", { name: asset.name })}
                onClick={() => onOpen(asset.path)}
              >
                {t("open")}
              </ActionButton>
              {canWrite ? (
                <ActionButton
                  kind="quiet"
                  size="sm"
                  disabled={busy}
                  aria-label={t("deleteNamed", { name: asset.name })}
                  onClick={() => onDelete(asset.path, asset.name)}
                >
                  {t("delete")}
                </ActionButton>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
