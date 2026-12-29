"use client";

import * as React from "react";
import {
  createUiClient,
  type ResourceImportDryRunSummary,
  type ResourceImportPrepareResponse,
  type ResourceImportRun,
} from "@masarx/api";
import { readWholeFile, type ReadFile } from "./read-file";
import {
  buildFile,
  keepImportRows,
  rowIssues,
  type FileRow,
  type Fixes,
  type Issue,
} from "./shipment-file";
import { putRunInAddress, useImportRun } from "./use-import-run";

/** A file, how its columns are read, and corrections. `numbers` keeps each row's place in the file the person chose. */
export type Sheet<Plan> = {
  file: File;
  name: string;
  read: ReadFile;
  rows: FileRow[];
  numbers: number[];
  plan: Plan;
  fixes: Fixes;
};
export type LeftOut = { number: number; row: FileRow; issues: Issue[] };

export type Verdict = {
  rows: Map<number, Issue[]>;
  unnamed: number;
  check: (field: string, value: string) => string | null;
};

export type UploadRules<Plan> = {
  /** Everything the server needs besides the file. */
  request: (sheet: Sheet<Plan>) => {
    resource_key: string;
    write_mode: string;
    rule_source: string;
    rules: unknown;
    row_overrides: unknown;
    scope_context: unknown;
  };
  /** What is wrong with each row, and the check a correction must pass, from the server's answer. */
  judge: (sheet: Sheet<Plan>, answer: ResourceImportPrepareResponse) => Verdict;
  /** What the server matched by itself, when the person has not changed the matching. */
  learn?: (sheet: Sheet<Plan>, answer: ResourceImportPrepareResponse) => Plan;
};

const NOTHING: Verdict = { rows: new Map(), unnamed: 0, check: () => null };

/** A prepared upload read back after a reload has the same facts as the check that made it. */
function fromRun(run: ResourceImportRun): ResourceImportDryRunSummary {
  const summary = (
    run.summary && typeof run.summary === "object" ? run.summary : {}
  ) as ResourceImportDryRunSummary;
  return {
    ...summary,
    ...run,
    run_id: run.id,
    rows: run.rows,
  } as ResourceImportDryRunSummary;
}

/** One upload from the chosen file to the started run. Only `create` creates anything, and only from a clean check. */
export function useUpload<Plan>(rules: UploadRules<Plan>) {
  const ui = React.useMemo(() => createUiClient(), []);
  const run = useImportRun();
  const [sheet, setSheet] = React.useState<Sheet<Plan> | null>(null);
  const [checked, setChecked] = React.useState<{
    dryRun: ResourceImportDryRunSummary;
    fixes: Fixes;
    answer: ResourceImportPrepareResponse;
    verdict: Verdict;
  } | null>(null);
  const [leftOut, setLeftOut] = React.useState<LeftOut[]>([]);
  const [busy, setBusy] = React.useState<"read" | "check" | "create" | null>(
    null,
  );
  const [error, setError] = React.useState<unknown>(null);
  const turn = React.useRef(0);
  const reading = React.useRef<AbortController | null>(null);
  const requestAbort = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    const controller = new AbortController();
    requestAbort.current = controller;
    return () => {
      controller.abort();
      requestAbort.current?.abort();
      requestAbort.current = null;
    };
  }, []);

  // React may run an effect again on a page that stays, so leaving is remembered instead of cancelling the work.
  const here = React.useRef(true);
  React.useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  /** Asks the server about every row. Returns nothing when it failed or a newer request took over. */
  const check = async (
    next: Sheet<Plan>,
    during: "check" | "create" = "check",
  ): Promise<ResourceImportPrepareResponse | null> => {
    const mine = ++turn.current;
    setBusy(during);
    setError(null);
    setSheet(next);
    try {
      const request = rules.request(next);
      const form = new FormData();
      form.set("file", next.file);
      form.set("resource_key", request.resource_key);
      form.set("sheet_name", next.read.selectedSheet);
      form.set("write_mode", request.write_mode);
      form.set("rule_source", request.rule_source);
      form.set("rules", JSON.stringify(request.rules));
      form.set("row_overrides", JSON.stringify(request.row_overrides));
      form.set("scope_context", JSON.stringify(request.scope_context));
      const answer = await ui.resourceImports.prepare(form, {
        signal: requestAbort.current?.signal,
      });
      if (mine !== turn.current || !here.current) return null;
      if (!answer.dry_run?.run_id)
        throw new Error("import check not confirmed");
      setChecked({
        dryRun: answer.dry_run,
        fixes: next.fixes,
        answer,
        verdict: rules.judge(next, answer),
      });
      if (rules.learn) setSheet({ ...next, plan: rules.learn(next, answer) });
      putRunInAddress(answer.dry_run.run_id);
      return answer;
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

  const clear = () => {
    turn.current += 1;
    reading.current?.abort();
    requestAbort.current?.abort();
    requestAbort.current = new AbortController();
    run.forget();
    setSheet(null);
    setChecked(null);
    setLeftOut([]);
    setError(null);
    setBusy(null);
  };

  /** Reads a file. `plan` decides how its columns are matched; it may refuse the file by throwing. */
  const read = async (
    file: File,
    sheetName: string | null,
    plan: (read: ReadFile) => Plan,
  ): Promise<Sheet<Plan> | null> => {
    clear();
    const mine = new AbortController();
    reading.current = mine;
    setBusy("read");
    try {
      const content = await readWholeFile(file, sheetName, mine.signal);
      if (mine.signal.aborted) return null;
      if (!content.all.length) throw new Error("no data rows");
      const next: Sheet<Plan> = {
        file,
        name: file.name,
        read: content,
        rows: content.all,
        numbers: content.all.map((_, index) => index + 1),
        plan: plan(content),
        fixes: {},
      };
      setSheet(next);
      return next;
    } catch (caught) {
      if (!mine.signal.aborted) setError(caught);
      return null;
    } finally {
      if (!mine.signal.aborted) setBusy(null);
    }
  };

  const reopenedRun =
    !checked && !sheet && !busy && run.status === "prepared" ? run.run : null;
  const dryRun = checked?.dryRun ?? (reopenedRun ? fromRun(reopenedRun) : null);
  const problems = React.useMemo(
    () =>
      checked?.verdict ??
      (reopenedRun
        ? { ...NOTHING, ...rowIssues(fromRun(reopenedRun), new Map()) }
        : NOTHING),
    [checked, reopenedRun],
  );

  /** Every reported problem of the row was changed since the check, to a value that passes here. */
  const isFixed = (row: number, fixes: Fixes = sheet?.fixes ?? {}) =>
    (problems.rows.get(row) ?? []).every(({ field }) => {
      const value = field ? fixes[row]?.[field] : undefined;
      return (
        value !== undefined &&
        value !== checked?.fixes[row]?.[field as string] &&
        !problems.check(field as string, value)
      );
    });
  const badRows = [...problems.rows.keys()].filter((row) => !isFixed(row));

  /** Keeps corrections; when nothing is left to fix the file is checked again by itself. */
  const fix = (fixes: Fixes) => {
    if (!sheet) return;
    const next = { ...sheet, fixes };
    setSheet(next);
    if (
      !problems.unnamed &&
      [...problems.rows.keys()].every((row) => isFixed(row, fixes))
    )
      void check(next);
  };

  const fixedCount = problems.rows.size - badRows.length;
  const ready = dryRun
    ? (dryRun.will_create ?? 0) + (dryRun.will_update ?? 0) + fixedCount
    : 0;
  const working = busy !== null || run.busy !== null;
  const canCreate =
    ready > 0 &&
    !(dryRun?.unresolved_targets ?? []).length &&
    problems.unnamed === 0 &&
    (sheet ? true : problems.rows.size === 0);

  /** Creates the rows that are ready. Rows still wrong are taken out first and that smaller file is checked again. */
  const create = async (saveProfile?: Record<string, unknown>) => {
    if (!dryRun?.run_id || working || !canCreate) return;
    let runId = dryRun.run_id;
    if (sheet && problems.rows.size) {
      const keep = keepImportRows(
        sheet.rows.map((_, index) => index + 1),
        badRows,
      );
      const rows = keep.map((row) => sheet.rows[row - 1] as FileRow);
      const next: Sheet<Plan> = badRows.length
        ? {
            ...sheet,
            file: buildFile(sheet.read.headers, rows, sheet.name),
            read: {
              ...sheet.read,
              format: "csv",
              selectedSheet: "Sheet1",
              workbookSheets: ["Sheet1"],
            },
            rows,
            numbers: keep.map((row) => sheet.numbers[row - 1] as number),
            fixes: Object.fromEntries(
              keep.flatMap((row, index) =>
                sheet.fixes[row] ? [[index + 1, sheet.fixes[row]]] : [],
              ),
            ) as Fixes,
          }
        : sheet;
      const again = (await check(next, "create"))?.dry_run;
      if (!again?.run_id) return;
      if (badRows.length) {
        const dropped = badRows.map((row) => ({
          number: sheet.numbers[row - 1] as number,
          row: sheet.rows[row - 1] as FileRow,
          issues: problems.rows.get(row) ?? [],
        }));
        setLeftOut((current) => [...current, ...dropped]);
      }
      // The smaller file can still be refused, for example a reference used a moment ago: show it, create nothing.
      if (
        (again.blocked_count ?? 0) > 0 ||
        !((again.will_create ?? 0) + (again.will_update ?? 0))
      )
        return;
      runId = again.run_id;
    }
    await run.start(runId, saveProfile);
  };

  return {
    run,
    sheet,
    setSheet,
    checked,
    dryRun,
    reopened: Boolean(reopenedRun),
    leftOut,
    busy,
    error,
    setError,
    working,
    problems,
    isFixed,
    badRows,
    fixedCount,
    ready,
    canCreate,
    read,
    check,
    clear,
    fix,
    create,
    showRun: Boolean(run.run) && run.status !== "prepared",
  };
}
