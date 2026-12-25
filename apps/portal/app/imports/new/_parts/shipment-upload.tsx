"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient, type ResourceImportDryRunSummary, type ResourceImportRun } from "@masarx/api";
import { ActionButton, Card, Chip, Field, fieldClasses, Notice, PageHead, Screen } from "../../../_kit";
import { usePortal } from "../../../_kit/client";
import { FileDrop } from "./file-drop";
import { readWholeFile, type ReadFile } from "./read-file";
import { RowProblems, type Service } from "./row-problems";
import { RunPanel } from "./run-panel";
import {
  buildFile,
  cellValue,
  checkRows,
  checkValue,
  lostZero,
  matchHeadings,
  missingFields,
  rowIssues,
  saveCsv,
  SHIPMENT_FIELDS,
  toRowOverrides,
  toRules,
  type FileRow,
  type Fixes,
} from "./shipment-file";
import { saveTemplate } from "./template";
import { putRunInAddress, useImportRun } from "./use-import-run";
import { useUploadWords } from "./words";

const NO_OWN = new Map();
const words2 = (value: unknown) => String(value ?? "");

/** What the server is asked to check: a file, how its columns are read, and corrections. `numbers` keeps each row's place in the first file. */
type Sheet = { file: File; name: string; read: ReadFile; rows: FileRow[]; numbers: number[]; matched: Record<string, string>; fixes: Fixes };
type Checked = { dryRun: ResourceImportDryRunSummary; fixes: Fixes };
type LeftOut = { number: number; row: FileRow; why: string }[];

/** A prepared upload read back after a reload has the same facts as the check that made it. */
function fromRun(run: ResourceImportRun): ResourceImportDryRunSummary {
  const summary = (run.summary && typeof run.summary === "object" ? run.summary : {}) as ResourceImportDryRunSummary;
  return { ...summary, ...run, run_id: run.id } as ResourceImportDryRunSummary;
}

/** Upload a file of shipments: choose, fix, create, result. For senders and client admins. */
export function ShipmentUpload() {
  const t = useTranslations("portal.import");
  const words = useUploadWords();
  const { href, scopeType } = usePortal();
  const ui = React.useMemo(() => createUiClient(), []);
  const state = useImportRun();
  const choosesSender = scopeType === "client";
  const senders = useQuery({
    queryKey: ["portal-import-senders"],
    enabled: choosesSender,
    queryFn: () => ui.listResource("senders", { status: "active" }, 200, 0, { key: "name", direction: "asc" }),
  });
  const serviceQuery = useQuery({ queryKey: ["portal-import-services"], queryFn: () => ui.listLookupValues("service_type") });
  const services = React.useMemo<Service[]>(() => (serviceQuery.data ?? []).map(({ value, label }) => ({ value, label: label || value })), [serviceQuery.data]);
  const serviceNames = React.useMemo(() => services.flatMap((service) => [service.value, service.label]), [services]);

  const [sender, setSender] = React.useState("");
  const [sheet, setSheet] = React.useState<Sheet | null>(null);
  const [checked, setChecked] = React.useState<Checked | null>(null);
  const [leftOut, setLeftOut] = React.useState<LeftOut>([]);
  const [columns, setColumns] = React.useState(false);
  const [busy, setBusy] = React.useState<"read" | "check" | "create" | null>(null);
  const [error, setError] = React.useState<unknown>(null);
  const turn = React.useRef(0);
  const reading = React.useRef<AbortController | null>(null);
  const heading = React.useRef<HTMLHeadingElement>(null);

  const senderRows = React.useMemo(() => (senders.data?.items ?? []) as { id?: string; name?: string; brand_name?: string }[], [senders.data]);
  const senderId = sender || (senderRows.length === 1 ? words2(senderRows[0]?.id) : "");
  const senderName = senderRows.find((row) => row.id === senderId)?.name;

  React.useEffect(
    () => () => {
      turn.current += 1;
      reading.current?.abort();
    },
    []
  );

  /** One check on the server. Nothing is created by it. */
  const check = async (next: Sheet, forSender: string, during: "check" | "create" = "check"): Promise<ResourceImportDryRunSummary | null> => {
    const mine = ++turn.current;
    setBusy(during);
    setError(null);
    setSheet(next);
    try {
      const form = new FormData();
      form.set("file", next.file);
      form.set("resource_key", "shipments");
      form.set("sheet_name", next.read.selectedSheet);
      form.set("write_mode", "create");
      form.set("rule_source", "manual");
      form.set("rules", JSON.stringify(toRules(next.matched)));
      form.set("row_overrides", JSON.stringify(toRowOverrides(next.fixes)));
      form.set("scope_context", JSON.stringify(choosesSender ? { sender: forSender } : {}));
      const { dry_run: dryRun } = await ui.resourceImports.prepare(form);
      if (mine !== turn.current) return null;
      if (!dryRun?.run_id) throw new Error("import check not confirmed");
      setChecked({ dryRun, fixes: next.fixes });
      setColumns(false);
      putRunInAddress(dryRun.run_id);
      return dryRun;
    } catch (caught) {
      if (mine === turn.current) {
        setChecked(null);
        setError(caught);
      }
      return null;
    } finally {
      if (mine === turn.current) setBusy(null);
    }
  };

  const choose = async (file: File, sheetName: string | null = null) => {
    reading.current?.abort();
    const mine = new AbortController();
    reading.current = mine;
    turn.current += 1;
    state.forget();
    setBusy("read");
    setError(null);
    setChecked(null);
    setLeftOut([]);
    setSheet(null);
    try {
      const read = await readWholeFile(file, sheetName, mine.signal);
      if (mine.signal.aborted) return;
      if (!read.all.length) throw new Error("no data rows");
      const matched = matchHeadings(read.headers);
      const next: Sheet = { file, name: file.name, read, rows: read.all, numbers: read.all.map((_, index) => index + 1), matched, fixes: {} };
      if (missingFields(matched).length) {
        setSheet(next);
        setColumns(true);
        setBusy(null);
      } else {
        await check(next, senderId);
      }
    } catch (caught) {
      if (mine.signal.aborted) return;
      setError(caught);
      setBusy(null);
    }
  };

  const restart = () => {
    turn.current += 1;
    reading.current?.abort();
    state.forget();
    setSheet(null);
    setChecked(null);
    setLeftOut([]);
    setError(null);
    setColumns(false);
    setBusy(null);
  };

  const reopened = !checked && !sheet && state.run && state.status === "prepared" ? fromRun(state.run) : null;
  const dryRun = checked?.dryRun ?? reopened;
  const own = React.useMemo(() => (sheet && checked ? checkRows(sheet.rows, sheet.matched, checked.fixes, serviceNames) : NO_OWN), [checked, serviceNames, sheet]);
  const problems = React.useMemo(() => (dryRun ? rowIssues(dryRun, own) : { rows: new Map(), unnamed: 0 }), [dryRun, own]);

  /** Every reported problem of the row was changed since the check, to a value that passes here. */
  const isFixed = (row: number, fixes = sheet?.fixes ?? {}) =>
    (problems.rows.get(row) ?? []).every((issue: { field: string | null }) => {
      const value = issue.field ? fixes[row]?.[issue.field] : undefined;
      return value !== undefined && value !== checked?.fixes[row]?.[issue.field as string] && !checkValue(issue.field as string, value, serviceNames);
    });
  const badRows = [...problems.rows.keys()].filter((row) => !isFixed(row));
  const fixedCount = problems.rows.size - badRows.length;

  const applyFixes = (fixes: Fixes) => {
    if (!sheet) return;
    const next = { ...sheet, fixes };
    setSheet(next);
    if (problems.unnamed === 0 && [...problems.rows.keys()].every((row) => isFixed(row, fixes))) void check(next, senderId);
  };

  const zeroRows = sheet
    ? badRows.filter((row) => problems.rows.get(row).some((issue: { field: string }) => issue.field === "recipient_phone") && lostZero(cellValue(sheet.rows[row - 1], sheet.fixes[row], sheet.matched, "recipient_phone")))
    : [];

  const create = async () => {
    if (!dryRun?.run_id || busy || state.busy) return;
    let runId = dryRun.run_id;
    if (sheet && problems.rows.size) {
      const keep = sheet.rows.map((_, index) => index + 1).filter((row) => !badRows.includes(row));
      const dropped = badRows.map((row) => ({
        number: sheet.numbers[row - 1] as number,
        row: sheet.rows[row - 1] as FileRow,
        why: problems.rows.get(row).map((issue: { code: string }) => words.problem(issue.code)).join(" · "),
      }));
      const rows = keep.map((row) => sheet.rows[row - 1] as FileRow);
      const next: Sheet = badRows.length
        ? {
            ...sheet,
            file: buildFile(sheet.read.headers, rows, sheet.name),
            read: { ...sheet.read, format: "csv", selectedSheet: "Sheet1", workbookSheets: ["Sheet1"] },
            rows,
            numbers: keep.map((row) => sheet.numbers[row - 1] as number),
            fixes: Object.fromEntries(keep.flatMap((row, index) => (sheet.fixes[row] ? [[index + 1, sheet.fixes[row]]] : []))) as Fixes,
          }
        : sheet;
      const again = await check(next, senderId, "create");
      if (!again?.run_id) return;
      if (dropped.length) setLeftOut((current) => [...current, ...dropped]);
      // The smaller file can still be refused, for example a reference used a moment ago: show it, create nothing.
      if ((again.blocked_count ?? 0) > 0 || !again.will_create) return;
      runId = again.run_id;
    }
    await state.start(runId);
  };

  const ready = dryRun ? (dryRun.will_create ?? 0) + fixedCount : 0;
  const total = dryRun?.total_rows ?? 0;
  const showRun = state.run && state.status !== "prepared";
  const working = busy !== null || state.busy !== null;
  const canCreate = ready > 0 && problems.unnamed === 0 && (sheet ? true : problems.rows.size === 0);

  React.useEffect(() => {
    if (checked) heading.current?.focus({ preventScroll: true });
  }, [checked]);

  const busyText = busy === "read" ? t("busy.reading") : busy ? t("busy.checking", { count: sheet?.rows.length ?? 0 }) : state.opening ? t("busy.opening") : null;
  const leftOutCard = leftOut.length ? (
    <Card
      title={t("rows.leftOut", { count: leftOut.length })}
      actions={
        <ActionButton
          size="sm"
          icon="download"
          onClick={() => {
            const headings = sheet?.read.headers ?? Object.keys(leftOut[0]?.row ?? {});
            saveCsv(`${(sheet?.name ?? "upload").replace(/\.\w+$/, "")}-${t("run.fileSuffix")}.csv`, [
              [...headings, t("run.why")],
              ...leftOut.map((entry) => [...headings.map((key) => entry.row[key]), entry.why]),
            ]);
          }}
        >
          {t("run.download")}
        </ActionButton>
      }
    >
      <p className="text-ui-subtle">{t("rows.leftOutNext")}</p>
    </Card>
  ) : null;

  return (
    <Screen narrow data-testid="portal-resource-import-ready">
      <PageHead title={t("title")} back={{ href: href("/resources/shipments"), label: t("backToShipments") }} />
      <p role="status" className="sr-only">
        {busyText ?? (dryRun && !showRun ? t("rows.ready", { ready, total }) : "")}
      </p>

      {showRun ? (
        <RunPanel
          state={state}
          shipments
          open={{ href: href("/resources/shipments"), label: t("openShipments") }}
          onAgain={restart}
          testId="portal-resource-import-run"
        >
          {leftOutCard}
        </RunPanel>
      ) : state.openError ? (
        <Notice
          tone="danger"
          role="alert"
          actions={
            <>
              <ActionButton size="sm" onClick={() => void state.reopen()}>
                {t("retry")}
              </ActionButton>
              <ActionButton size="sm" onClick={restart}>
                {t("run.again")}
              </ActionButton>
            </>
          }
        >
          {words.error(state.openError)}
        </Notice>
      ) : (
        <>
          {choosesSender ? (
            <Card>
              <Field label={t("sender")} htmlFor="import-sender" error={senders.isError ? t("senderFailed") : undefined}>
                <select
                  className={fieldClasses}
                  value={senderId}
                  disabled={working || senders.isPending || Boolean(reopened)}
                  onChange={(event) => {
                    setSender(event.target.value);
                    setChecked(null);
                    if (sheet && event.target.value && !missingFields(sheet.matched).length) void check(sheet, event.target.value);
                  }}
                  data-testid="portal-resource-import-scope-sender"
                >
                  <option value="">{senders.isPending ? t("loading") : t("senderChoose")}</option>
                  {senderRows.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </select>
              </Field>
              {senders.isError ? (
                <ActionButton className="mt-2" size="sm" icon="refresh" onClick={() => void senders.refetch()}>
                  {t("retry")}
                </ActionButton>
              ) : null}
            </Card>
          ) : null}

          {error || state.error ? (
            <Notice
              tone="danger"
              role="alert"
              actions={
                sheet && !checked && !columns ? (
                  <ActionButton size="sm" busy={working} onClick={() => void check(sheet, senderId)}>
                    {t("retry")}
                  </ActionButton>
                ) : null
              }
            >
              {words.error(error ?? state.error?.error)}
            </Notice>
          ) : null}

          {columns && sheet ? (
            <Columns
              sheet={sheet}
              busy={working}
              onBack={checked ? () => setColumns(false) : undefined}
              onSave={(matched) => void check({ ...sheet, matched }, senderId)}
            />
          ) : dryRun && busy !== "read" ? (
            <Card data-testid="portal-resource-import-review" aria-busy={working || undefined}>
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1 basis-60">
                    <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold outline-none">
                      {t("rows.ready", { ready, total })}
                    </h2>
                    <p className="break-words text-[13px] text-ui-subtle">
                      <bdi>{sheet?.name ?? dryRun.source_file_name}</bdi>
                      {senderName ? (
                        <>
                          {" · "}
                          <bdi>{senderName}</bdi>
                        </>
                      ) : null}
                    </p>
                  </div>
                  {sheet ? (
                    <ActionButton size="sm" kind="quiet" icon="columns" disabled={working} onClick={() => setColumns(true)}>
                      {t("columns.open")}
                    </ActionButton>
                  ) : null}
                </div>
                {sheet && sheet.read.workbookSheets.length > 1 ? <SheetPicker sheet={sheet} disabled={working} onPick={(name) => void choose(sheet.file, name)} /> : null}
                {dryRun.will_skip ? <p>{t("rows.skip", { count: dryRun.will_skip })}</p> : null}

                {zeroRows.length ? (
                  <Notice
                    tone="warning"
                    icon="phone"
                    actions={
                      <ActionButton
                        size="sm"
                        disabled={working}
                        onClick={() => {
                          const fixes = { ...(sheet as Sheet).fixes };
                          zeroRows.forEach((row) => {
                            const phone = cellValue(sheet?.rows[row - 1], fixes[row], (sheet as Sheet).matched, "recipient_phone");
                            fixes[row] = { ...fixes[row], recipient_phone: `0${phone}` };
                          });
                          applyFixes(fixes);
                        }}
                      >
                        {t("rows.zeroFix")}
                      </ActionButton>
                    }
                  >
                    {t("rows.zero", { count: zeroRows.length })}
                  </Notice>
                ) : null}

                {problems.rows.size && sheet ? (
                  <RowProblems
                    rows={sheet.rows}
                    problems={problems.rows}
                    isFixed={(row) => isFixed(row)}
                    numberOf={(row) => sheet.numbers[row - 1] ?? row}
                    matched={sheet.matched}
                    fixes={sheet.fixes}
                    services={services}
                    disabled={working}
                    onFix={(row, values) => applyFixes({ ...sheet.fixes, [row]: { ...sheet.fixes[row], ...values } })}
                  />
                ) : null}
                {problems.unnamed ? <p className="text-ui-danger">{t("rows.unnamed", { count: problems.unnamed })}</p> : null}
                {(dryRun.blocked_count ?? 0) > 0 && !sheet ? <p>{t("rows.chooseAgain")}</p> : null}
                {badRows.length && canCreate ? <p className="text-ui-subtle">{t("rows.leaveOut", { count: badRows.length })}</p> : null}
                {!ready && !badRows.length ? <p>{t("rows.nothing")}</p> : null}

                <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
                  {canCreate ? (
                    <ActionButton kind="main" busy={busy === "create" || state.busy === "start"} disabled={working} onClick={() => void create()} data-testid="portal-resource-import-approve-import">
                      {t("create", { count: ready })}
                    </ActionButton>
                  ) : null}
                  {fixedCount && badRows.length ? (
                    <ActionButton busy={busy === "check"} disabled={working} onClick={() => void check(sheet as Sheet, senderId)} data-testid="portal-resource-import-rebuild-review">
                      {t("rows.checkAgain")}
                    </ActionButton>
                  ) : null}
                  <ActionButton kind={canCreate ? "line" : "main"} disabled={working} onClick={restart}>
                    {t("another")}
                  </ActionButton>
                </div>
              </div>
            </Card>
          ) : (
            <Card>
              <FileDrop
                label={t("drop")}
                hint={choosesSender && !senderId ? t("senderFirst") : t("dropHint")}
                busy={busyText}
                disabled={choosesSender && !senderId}
                onFile={(file) => void choose(file)}
                testId="portal-resource-import-file-input"
              />
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <ActionButton size="sm" icon="download" onClick={() => void saveTemplate(`${t("templateName")}.xlsx`).catch(setError)}>
                  {t("template")}
                </ActionButton>
              </div>
            </Card>
          )}

          {leftOutCard}
          {!dryRun && !columns && !busy ? <FileGuide /> : null}
        </>
      )}
    </Screen>
  );
}

function SheetPicker({ sheet, disabled, onPick }: { sheet: Sheet; disabled: boolean; onPick: (name: string) => void }) {
  const t = useTranslations("portal.import");
  return (
    <Field label={t("sheet")} htmlFor="import-sheet" className="max-w-xs">
      <select className={fieldClasses} value={sheet.read.selectedSheet} disabled={disabled} onChange={(event) => onPick(event.target.value)} data-testid="portal-resource-import-sheet-select">
        {sheet.read.workbookSheets.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Which column of the file is what. Shown by itself only when something needed was not recognised. */
function Columns({ sheet, busy, onBack, onSave }: { sheet: Sheet; busy: boolean; onBack?: () => void; onSave: (matched: Record<string, string>) => void }) {
  const t = useTranslations("portal.import");
  const [matched, setMatched] = React.useState(sheet.matched);
  const missing = missingFields(matched);
  const example = (key: string) => sheet.rows.map((row) => String(row[matched[key] ?? ""] ?? "").trim()).find(Boolean) ?? "";
  return (
    <Card title={t("columns.title")} data-testid="portal-resource-import-columns">
      <p className="mb-3 break-words text-ui-subtle">
        <bdi>{sheet.name}</bdi>
      </p>
      {missing.length ? <p className="mb-3">{t("columns.missing", { count: missing.length })}</p> : null}
      <ul className="divide-y divide-ui-border border-y border-ui-border">
        {SHIPMENT_FIELDS.map((field) => (
          <li key={field.key} className="grid items-center gap-x-3 gap-y-1.5 py-2.5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)]">
            <label htmlFor={`import-column-${field.key}`} className="font-medium">
              {t(`fields.${field.key}`)}
              {field.required && !matched[field.key] ? (
                <Chip tone="warning" className="ms-2">
                  {t("columns.needed")}
                </Chip>
              ) : null}
            </label>
            <select
              id={`import-column-${field.key}`}
              className={fieldClasses}
              value={matched[field.key] ?? ""}
              onChange={(event) => {
                const heading = event.target.value;
                setMatched((current) => {
                  const next = Object.fromEntries(Object.entries(current).filter(([key, value]) => key !== field.key && value !== heading));
                  return heading ? { ...next, [field.key]: heading } : next;
                });
              }}
            >
              <option value="">{t(field.required ? "columns.choose" : "columns.none")}</option>
              {sheet.read.headers.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <span className="truncate text-[13px] text-ui-subtle">
              <bdi>{example(field.key)}</bdi>
            </span>
          </li>
        ))}
      </ul>
      <div className="mt-4 flex flex-wrap gap-2 max-md:[&>*]:flex-1">
        <ActionButton kind="main" busy={busy} disabled={missing.length > 0} onClick={() => onSave(matched)}>
          {t("columns.check", { count: sheet.rows.length })}
        </ActionButton>
        {onBack ? (
          <ActionButton disabled={busy} onClick={onBack}>
            {t("back")}
          </ActionButton>
        ) : null}
      </div>
    </Card>
  );
}

function FileGuide() {
  const t = useTranslations("portal.import");
  return (
    <Card title={t("guide.title")}>
      <dl className="divide-y divide-ui-border">
        {SHIPMENT_FIELDS.map((field) => (
          <div key={field.key} className="flex flex-wrap gap-x-3 gap-y-0.5 py-2">
            <dt className="w-48 shrink-0 break-all font-mono text-[13px]">
              <bdi>{field.key}</bdi>
            </dt>
            <dd className="min-w-0 flex-1 basis-40">
              {t(`fields.${field.key}`)}
              {field.required ? <span className="ms-2 font-medium text-ui-ink">{t("guide.needed")}</span> : null}
              {t.has(`hints.${field.key}`) ? <span className="block text-[13px] text-ui-subtle">{t(`hints.${field.key}`)}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
