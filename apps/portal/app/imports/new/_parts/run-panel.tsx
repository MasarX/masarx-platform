"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { Modal, ModalContent, ModalTitle, useBrowserExport } from "@masarx/ui/client";
import type { ResourceImportRun } from "@masarx/api";
import { resolveTrustedExternalDataUrl } from "../../../../../../packages/ui/src/url-guard";
import {
  ActionButton,
  buttonClasses,
  Card,
  Chip,
  Facts,
  Field,
  fieldClasses,
  Icon,
  Notice,
  Technical,
  type Tone,
} from "../../../_kit";
import { useFormat } from "../../../_kit/client";
import { saveCsv } from "./shipment-file";
import { isMoving, type ImportRunState } from "./use-import-run";
import { useUploadWords } from "./words";

const TONES: Record<string, Tone> = {
  queued: "neutral",
  processing: "info",
  completed: "success",
  completed_with_errors: "warning",
  failed: "danger",
  canceled: "neutral",
  cancelled: "neutral",
};
const NOT_CREATED = new Set(["failed", "skipped", "blocked", "canceled"]);

const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const word = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

/** The server's reasons for one row: a known code first, else its own message. */
export function rowReasons(
  row: NonNullable<ResourceImportRun["rows"]>[number],
): { code: string; message: string }[] {
  const codes = (row.reason_codes ?? []).map(String);
  const messages = (row.reason_messages ?? []).map(String);
  const reasons = Array.from(
    { length: Math.max(codes.length, messages.length) },
    (_, index) => ({
      code: codes[index] ?? "",
      message: messages[index] ?? "",
    }),
  );
  // A row that fails while it is created carries its real code as the message.
  return reasons
    .map((reason) =>
      reason.code === "execution_failed" && /^[a-z_]+$/.test(reason.message)
        ? { code: reason.message, message: "" }
        : reason,
    )
    .filter(
      (reason, index, all) =>
        all.findIndex(
          (other) =>
            other.code === reason.code && other.message === reason.message,
        ) === index,
    );
}

/** Progress, then the result, of one upload. Shipments get their own words; every other table says rows. */
export function RunPanel({
  state,
  shipments,
  open,
  onAgain,
  children,
  testId,
}: {
  state: ImportRunState;
  shipments: boolean;
  open?: { href: string; label: string };
  onAgain: () => void;
  children?: React.ReactNode;
  testId: string;
}) {
  const t = useTranslations("portal.import");
  const requestExport = useBrowserExport();
  const words = useUploadWords();
  const format = useFormat();
  const heading = React.useRef<HTMLHeadingElement>(null);
  const [asking, setAsking] = React.useState(false);
  const [reason, setReason] = React.useState("");
  const { status, busy, error, stale } = state;
  const run = state.run as ResourceImportRun;
  const ended = !isMoving(status);

  React.useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [ended]);

  const created = run.created_count ?? 0;
  const updated = run.updated_count ?? 0;
  const failed = (run.failed_count ?? 0) + (run.blocked_count ?? 0);
  const skipped = run.skipped_count ?? 0;
  const total = run.total_rows ?? 0;
  const done = Math.min(
    created + updated + failed + skipped,
    total || Infinity,
  );
  const percent = total ? Math.round((done / total) * 100) : 0;
  const noun = shipments ? "shipments" : "rows";
  const rows = run.rows ?? [];
  const bad = ended
    ? rows.filter(
        (row) =>
          NOT_CREATED.has(String(row.execution_status ?? "")) ||
          ["failed", "skip", "block"].includes(String(row.action ?? "")),
      )
    : [];
  const badTotal =
    status === "canceled" || status === "cancelled"
      ? Math.max(total - created - updated, 0)
      : failed + skipped;
  const files = (run.artifacts ?? []).map((file) => ({
    ...file,
    href: resolveTrustedExternalDataUrl(word(file.signed_url)),
  }));
  const badFile = files.find(
    (file) => file.relation_type === "error_export" && file.href,
  );
  const allKnown = rows.length >= total;
  const summary = record(run.summary);
  const cancelReason =
    word(record(summary?.cancellation)?.reason) || word(summary?.cancel_reason);
  const known = [
    "queued",
    "processing",
    "completed",
    "completed_with_errors",
    "failed",
    "canceled",
    "cancelled",
  ].includes(status);
  const statusWord = known
    ? t(`run.status.${status === "cancelled" ? "canceled" : status}`)
    : status.replace(/_/g, " ");
  const title = !ended
    ? t(`run.moving.${noun}`)
    : status === "failed" && !created && !updated
      ? t(`run.none.${noun}`)
      : status === "canceled" || status === "cancelled"
        ? t("run.canceled")
        : t(`run.created.${noun}`, { count: created });

  const reasons = (row: (typeof rows)[number]) =>
    rowReasons(row)
      .map((entry) => words.problem(entry.code, entry.message))
      .join(" · ");
  const saveBad = async () => {
    if (!(await requestExport("import_errors_csv"))) return;
    const headings = [
      ...new Set(
        bad.flatMap((row) =>
          Object.keys(row.original_row ?? {}).filter(
            (key) => !key.startsWith("__row_override__"),
          ),
        ),
      ),
    ];
    saveCsv(
      `${word(run.source_file_name).replace(/\.\w+$/, "") || "upload"}-${t("run.fileSuffix")}.csv`,
      [
        [...headings, t("run.why")],
        ...bad.map((row) => [
          ...headings.map((key) => row.original_row?.[key]),
          reasons(row),
        ]),
      ],
    );
  };

  return (
    <div
      className="flex flex-col gap-4"
      data-testid={testId}
      data-status={status}
    >
      <Card>
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1 basis-60">
            <h2
              ref={heading}
              tabIndex={-1}
              className="text-lg font-semibold outline-none"
            >
              {title}
            </h2>
            {run.source_file_name ? (
              <p className="break-words text-[13px] text-ui-subtle">
                <bdi>{run.source_file_name}</bdi>
              </p>
            ) : null}
          </div>
          <Chip tone={TONES[status] ?? "neutral"}>{statusWord}</Chip>
        </div>
        <p role="status" className="sr-only">
          {ended ? title : t("run.progress", { done, total })}
        </p>

        {!ended ? (
          <div className="mt-4 flex flex-col gap-3">
            <div
              role="progressbar"
              aria-label={title}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              className="h-2 overflow-hidden rounded-full bg-ui-highlight"
            >
              <div
                className="h-full rounded-full bg-ui-accent transition-[width] motion-reduce:transition-none"
                style={{ width: `${Math.max(percent, 2)}%` }}
              />
            </div>
            <p aria-hidden>{t("run.progress", { done, total })}</p>
            <p className="text-ui-subtle">{t("run.leave")}</p>
          </div>
        ) : (
          <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-ui-muted">
            {updated ? <li>{t("run.updated", { count: updated })}</li> : null}
            {failed ? (
              <li className="font-medium text-ui-danger">
                {t(`run.failed.${noun}`, { count: failed })}
              </li>
            ) : null}
            {skipped ? <li>{t("run.skipped", { count: skipped })}</li> : null}
            {run.completed_at ? (
              <li>{format.dateTime(run.completed_at)}</li>
            ) : null}
          </ul>
        )}
        {cancelReason ? (
          <p className="mt-2 break-words text-ui-muted">
            {t("run.canceledWhy")} <bdi>{cancelReason}</bdi>
          </p>
        ) : null}

        <div className="mt-4 flex flex-wrap gap-2 max-md:[&>*]:flex-1">
          {ended && open && created + updated > 0 ? (
            <a className={buttonClasses("main")} href={open.href}>
              {open.label}
            </a>
          ) : null}
          {ended ? (
            <ActionButton
              kind={open && created + updated > 0 ? "line" : "main"}
              icon="upload"
              onClick={onAgain}
            >
              {t("run.again")}
            </ActionButton>
          ) : (
            <>
              <ActionButton
                kind="line"
                icon="refresh"
                busy={busy === "refresh"}
                disabled={Boolean(busy)}
                onClick={() => void state.refresh()}
                data-testid="portal-resource-import-refresh-import"
              >
                {t("run.refresh")}
              </ActionButton>
              <ActionButton
                kind="line"
                disabled={Boolean(busy)}
                onClick={() => {
                  setReason("");
                  setAsking(true);
                }}
                data-testid="portal-resource-import-cancel-import"
              >
                {t("run.cancel")}
              </ActionButton>
            </>
          )}
        </div>
      </Card>

      {stale ? (
        <Notice tone="warning" icon="offline" role="status">
          {t("run.stale")}
        </Notice>
      ) : null}
      {error && !asking ? (
        <Notice tone="danger" role="alert">
          {words.error(error.error)}
        </Notice>
      ) : null}

      {badTotal > 0 && ended ? (
        <Card
          title={t(`run.badTitle.${noun}`, { count: badTotal })}
          actions={
            badFile ? (
              <a
                className={buttonClasses("line", "sm")}
                href={badFile.href as string}
                target="_blank"
                rel="noreferrer"
              >
                <Icon name="download" />
                {t("run.download")}
              </a>
            ) : allKnown && bad.length ? (
              <ActionButton size="sm" icon="download" onClick={saveBad}>
                {t("run.download")}
              </ActionButton>
            ) : (
              <ActionButton
                size="sm"
                icon="refresh"
                busy={busy === "refresh"}
                onClick={() => void state.refresh()}
              >
                {t("run.refresh")}
              </ActionButton>
            )
          }
        >
          {!badFile && !allKnown ? (
            <p className="mb-2 text-ui-subtle">{t("run.preparing")}</p>
          ) : null}
          <ul className="divide-y divide-ui-border">
            {bad.map((row) => (
              <li key={row.row_number} className="flex gap-3 py-2.5">
                <span className="w-16 shrink-0 text-ui-subtle">
                  {t("rows.row", { row: row.row_number })}
                </span>
                <span className="min-w-0 break-words">
                  {reasons(row) ||
                    t(
                      `run.status.${status === "failed" ? "failed" : "canceled"}`,
                    )}
                </span>
              </li>
            ))}
          </ul>
          {badTotal > bad.length ? (
            <p className="pt-2 text-ui-subtle">
              {t("rows.more", { count: badTotal - bad.length })}
            </p>
          ) : null}
        </Card>
      ) : null}

      {children}

      <Technical label={t("technical")}>
        <Facts
          items={[
            { label: t("run.id"), value: run.id, mono: true },
            { label: t("run.statusLabel"), value: statusWord },
            { label: t("run.started"), value: format.dateTime(run.started_at) },
            { label: t("run.ended"), value: format.dateTime(run.completed_at) },
            ...files.map((file) => ({
              label: t(
                file.relation_type === "error_export"
                  ? "run.badFile"
                  : "run.sourceFile",
              ),
              value: file.href ? (
                <a
                  className="text-ui-ink underline underline-offset-4"
                  href={file.href}
                  target="_blank"
                  rel="noreferrer"
                >
                  {file.file_name || t("run.sourceFile")}
                </a>
              ) : (
                file.file_name
              ),
            })),
          ].filter((item) => item.value)}
        />
      </Technical>

      <Modal
        open={asking}
        onOpenChange={(next) => (busy ? undefined : setAsking(next))}
      >
        <ModalContent aria-describedby="import-cancel-text">
          <form
            className="flex flex-col gap-4 text-sm"
            onSubmit={async (event) => {
              event.preventDefault();
              if (reason.trim() && (await state.cancel(reason.trim())))
                setAsking(false);
            }}
          >
            <ModalTitle>{t("run.cancelTitle")}</ModalTitle>
            <p id="import-cancel-text">{t(`run.cancelText.${noun}`)}</p>
            <Field label={t("run.cancelReason")} htmlFor="import-cancel-reason">
              <input
                className={fieldClasses}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                required
                maxLength={500}
                autoComplete="off"
              />
            </Field>
            {error?.during === "cancel" ? (
              <p role="alert" className="text-ui-danger">
                {words.error(error.error)}
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <ActionButton
                disabled={Boolean(busy)}
                onClick={() => setAsking(false)}
              >
                {t("run.keep")}
              </ActionButton>
              <ActionButton
                type="submit"
                kind="danger"
                busy={busy === "cancel"}
                disabled={!reason.trim()}
              >
                {t("run.cancel")}
              </ActionButton>
            </div>
          </form>
        </ModalContent>
      </Modal>
    </div>
  );
}
