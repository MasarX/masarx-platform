"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  createUiClient,
  hasCapability,
  inferTabularFieldRules,
  resolveCapabilitySet,
  resolveEnumOptions,
  resolveImportAcceptedFormats,
  resolveImportableColumns,
  resolveImportCapability,
  resolveImportEnabled,
  resolveImportIdentityColumns,
  resolveImportWriteMode,
  resolveInlineRelatedNodeContracts,
  resolveLookupOptions,
  resolveTabularRuleMode,
  type ResourceImportDryRunSummary,
  type ResourceImportProfileSummary,
  type TabularImportFieldRule,
  type UiMe,
  type UiReadColumn,
  type UiReadRegistry,
  type UiReadResource,
} from "@masarx/api";
import {
  buildResourceImportRecordHref,
  deriveResourceImportHandoffRows,
} from "../../../../../../packages/ui/src/resource-import-handoff";
import { sanitizeTargetFieldForTestId } from "../../../../../../packages/ui/src/resource-import/target-field-test-id";
import { resolveTrustedExternalDataUrl } from "../../../../../../packages/ui/src/url-guard";
import { buildHref } from "../../../../../../packages/ui/src/url";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Chip,
  Field,
  fieldClasses,
  Notice,
  PageHead,
  Screen,
  Technical,
} from "../../../_kit";
import { usePortal } from "../../../_kit/client";
import { Steps } from "../../../_kit/steps";
import {
  activeNodes,
  cleanRules,
  fillOf,
  linkedResource,
  mergeNodes,
  neededByServer,
  OWNER_LEVELS,
  ownerColumn,
  ownerLocked,
  pickOwner,
  referenceFilters,
  resolveOwner,
  setFill,
  targetFields,
  unmatched,
  withoutNode,
  type Owner,
  type TargetField,
} from "./data-rules";
import { FileDrop } from "./file-drop";
import { LeftOutCard } from "./left-out";
import { RecordPicker } from "./record-picker";
import { RowProblems, type FieldKit } from "./row-problems";
import { RunPanel } from "./run-panel";
import { rowIssues, type Fixes } from "./shipment-file";
import { OpenFailed, SheetPicker } from "./shipment-upload";
import { useUpload, type Sheet } from "./use-upload";
import { useUploadWords } from "./words";

const SpreadsheetPreview = dynamic(() =>
  import("../../../../../../packages/ui/src/mapping-studio/spreadsheet-preview").then(
    (mod) => ({ default: mod.SpreadsheetPreview }),
  ),
);
const OperationReportViewer = dynamic(() =>
  import("../../../../../../packages/ui/src/mapping-studio/operation-report-viewer").then(
    (mod) => ({ default: mod.OperationReportViewer }),
  ),
);

const ID = "portal-resource-import";
const SAME = "=same";
type Plan = {
  rules: TabularImportFieldRule[];
  added: string[];
  manual: boolean;
  /** The saved matching these rules came from. */
  saved?: ResourceImportProfileSummary;
};
type View = "file" | "match" | "check";
type Save = { mode: "none" | "update" | "new"; name: string };

export type DataUploadProps = {
  resource?: string | null;
  returnTo?: string | null;
  profile?: string | null;
  sheet?: string | null;
};

/** Upload a file into any table the person may import: file, match, check, result. */
export function DataUpload(props: DataUploadProps) {
  const t = useTranslations("portal.import");
  const ui = React.useMemo(() => createUiClient(), []);
  const { href } = usePortal();
  const start = useQuery({
    queryKey: ["portal-import-registry"],
    queryFn: async () => {
      const [registry, me] = await Promise.all([ui.readRegistry(), ui.me()]);
      return { registry, me };
    },
  });
  const tables = React.useMemo(
    () => importTables(start.data?.registry, start.data?.me),
    [start.data],
  );
  const back = resolveTrustedExternalDataUrl(
    props.returnTo ?? "",
    new Set<string>(),
  );

  if (start.data && tables.length)
    return (
      <Upload
        {...props}
        back={back}
        registry={start.data.registry}
        me={start.data.me}
        tables={tables}
      />
    );
  return (
    <Screen narrow data-testid={`${ID}-ready`}>
      <PageHead
        title={t("dataTitle")}
        back={back ? { href: back, label: t("back") } : undefined}
      />
      <Card>
        {start.isPending ? (
          <p role="status">{t("loading")}</p>
        ) : start.isError ? (
          <Notice
            tone="danger"
            role="alert"
            actions={
              <ActionButton
                size="sm"
                icon="refresh"
                onClick={() => void start.refetch()}
              >
                {t("retry")}
              </ActionButton>
            }
          >
            {t("tables.failed")}
          </Notice>
        ) : (
          <Blank action={<ActionLink href={href("")}>{t("home")}</ActionLink>}>
            {t("tables.none")}
          </Blank>
        )}
      </Card>
    </Screen>
  );
}

function importTables(
  registry: UiReadRegistry | undefined,
  me: UiMe | undefined,
): UiReadResource[] {
  const can = resolveCapabilitySet(me?.capabilities ?? []);
  return (registry?.resources ?? []).filter(
    (resource) =>
      resource?.key &&
      resolveImportEnabled(resource) &&
      hasCapability(can, resolveImportCapability(resource)),
  );
}

/** Column and table names in the person's language where there is one, else the server's own words. */
function useNames() {
  const arabic = useLocale().startsWith("ar");
  const columns = useTranslations("ui.resourceDetail.fields");
  return React.useMemo(() => {
    const words = (key: string) => key.replace(/_/g, " ").trim();
    return {
      table: (resource: UiReadResource) =>
        (arabic && resource.label_ar?.trim()) ||
        resource.label?.trim() ||
        words(resource.key),
      column: (column: UiReadColumn) =>
        (arabic && column.label_ar?.trim()) ||
        (columns.has(column.key)
          ? columns(column.key)
          : column.label?.trim() || words(column.key)),
    };
  }, [arabic, columns]);
}

function Upload({
  resource,
  returnTo,
  profile,
  sheet: firstSheet,
  back,
  registry,
  me,
  tables,
}: DataUploadProps & {
  back: string | null;
  registry: UiReadRegistry;
  me: UiMe;
  tables: UiReadResource[];
}) {
  const t = useTranslations("portal.import");
  const words = useUploadWords();
  const names = useNames();
  const { basePath, href, can } = usePortal();
  const sorted = React.useMemo(
    () =>
      [...tables].sort((a, b) => names.table(a).localeCompare(names.table(b))),
    [names, tables],
  );
  const asked = sorted.find((entry) => entry.key === resource?.trim());
  const [tableKey, setTableKey] = React.useState(asked?.key ?? "");
  const [mode, setMode] = React.useState<"create" | "upsert">(
    asked ? resolveImportWriteMode(asked) : "create",
  );
  const [picked, setPicked] = React.useState<Owner>({});
  const [view, setView] = React.useState<View>("file");
  const [save, setSave] = React.useState<Save>({
    mode: profile ? "new" : "none",
    name: profile ?? "",
  });
  const heading = React.useRef<HTMLHeadingElement>(null);

  const columnsOf = (key: string) =>
    sorted.find((entry) => entry.key === key) ?? null;
  const chosen = columnsOf(tableKey);
  const owner = resolveOwner(me, chosen, picked);

  const fieldsFor = (
    table: UiReadResource | null,
    plan: Plan,
    dryRun: ResourceImportDryRunSummary | null,
  ) => {
    const all = mergeNodes(
      dryRun?.available_related_nodes,
      resolveInlineRelatedNodeContracts(registry, table),
    );
    const nodes = activeNodes(all, plan.added, plan.rules, dryRun);
    return {
      all,
      nodes,
      fields: targetFields(
        resolveImportableColumns(table),
        nodes,
        neededByServer(dryRun),
        table?.scope_columns,
        owner,
      ),
    };
  };

  const upload = useUpload<Plan>({
    request: (sheet) => ({
      resource_key: tableKey,
      write_mode: mode,
      // "auto" lets the server use a saved matching for the same headings.
      rule_source:
        sheet.plan.manual || Object.keys(sheet.fixes).length
          ? "manual"
          : "auto",
      rules: cleanRules(sheet.plan.rules),
      row_overrides: Object.fromEntries(
        Object.entries(sheet.fixes).map(([row, values]) => [row, values]),
      ),
      scope_context: owner,
    }),
    judge: (sheet, answer) => {
      const dryRun = answer.dry_run ?? {};
      const known = new Map(
        fieldsFor(chosen, sheet.plan, dryRun).fields.map((field) => [
          field.target,
          field,
        ]),
      );
      return {
        ...rowIssues(dryRun, new Map(), (entry) => {
          const target = String(entry.fieldPath ?? "").trim();
          const field = known.get(target);
          return {
            code: String(entry.code ?? "").trim() || "unknown",
            field: field && !field.byOwner ? target : null,
            message: entry.message,
          };
        }),
        check: (target, value) => checkField(known.get(target), value),
      };
    },
    learn: (sheet, answer) =>
      sheet.plan.manual || !answer.resolved_rules?.length
        ? sheet.plan
        : {
            ...sheet.plan,
            rules: cleanRules(
              answer.resolved_rules as TabularImportFieldRule[],
            ),
          },
  });
  const {
    run,
    sheet,
    dryRun,
    busy,
    working,
    problems,
    badRows,
    ready,
    canCreate,
    error,
  } = upload;
  const plan: Plan = sheet?.plan ?? { rules: [], added: [], manual: false };
  // A reopened upload names its own table.
  const table = columnsOf(run.run?.resource_key ?? tableKey);
  const { all: allNodes, nodes, fields } = fieldsFor(table, plan, dryRun);
  const byTarget = new Map(fields.map((field) => [field.target, field]));
  const open = unmatched(fields, plan.rules);

  const checkedRun = upload.checked?.dryRun.run_id;
  React.useEffect(() => {
    if (checkedRun) heading.current?.focus({ preventScroll: true });
  }, [checkedRun, view]);

  const label = (field: TargetField) =>
    field.node
      ? `${nodeName(field.node)}: ${names.column(field.column)}`
      : names.column(field.column);
  const nodeName = (node: { node_key: string; node_label?: string | null }) =>
    t.has(`nodes.${node.node_key}`)
      ? t(`nodes.${node.node_key}`)
      : node.node_label || node.node_key.replace(/_/g, " ");

  const afterCheck = (
    answer: Awaited<ReturnType<typeof upload.check>>,
    sheet: Sheet<Plan>,
  ) => {
    if (!answer?.dry_run) return;
    const rules =
      sheet.plan.manual || !answer.resolved_rules?.length
        ? sheet.plan.rules
        : cleanRules(answer.resolved_rules as TabularImportFieldRule[]);
    const missing = unmatched(
      fieldsFor(chosen, { ...sheet.plan, rules }, answer.dry_run).fields,
      rules,
    );
    setView(
      missing.length || (answer.dry_run.unresolved_targets ?? []).length
        ? "match"
        : "check",
    );
  };
  const check = async (next: Sheet<Plan>) => {
    const answer = await upload.check(next);
    const resolved = cleanRules(
      (answer?.resolved_rules ?? []) as TabularImportFieldRule[],
    );
    // The server drops a saved matching's "same value" fields when it applies the matching itself,
    // so those rules are sent back once as the person's own.
    if (
      answer?.profile_match &&
      !next.plan.manual &&
      resolved.some((rule) => resolveTabularRuleMode(rule) === "fixed")
    ) {
      const again: Sheet<Plan> = {
        ...next,
        plan: {
          ...next.plan,
          rules: resolved,
          manual: true,
          saved: answer.profile_match,
        },
      };
      return afterCheck(await upload.check(again), again);
    }
    afterCheck(answer, next);
  };

  const choose = async (file: File, sheetName: string | null) => {
    setSave({ mode: profile ? "new" : "none", name: profile ?? "" });
    setView("file");
    const next = await upload.read(file, sheetName, (read) => {
      if (!resolveImportAcceptedFormats(table).includes(read.format))
        throw new Error("unsupported file format");
      return {
        rules: cleanRules(
          inferTabularFieldRules(read.headers, table, registry).rules,
        ),
        added: [],
        manual: false,
      };
    });
    if (!next) return;
    setView("match");
    await check(next);
  };
  const restart = () => {
    upload.clear();
    setView("file");
  };
  const change = (
    rules: TabularImportFieldRule[],
    added = plan.added,
    fixes: Fixes | undefined = undefined,
  ) => {
    if (sheet)
      upload.setSheet({
        ...sheet,
        plan: {
          rules,
          added,
          manual: true,
          saved: plan.saved ?? matchedProfile ?? undefined,
        },
        fixes: fixes ?? sheet.fixes,
      });
  };
  const pickTable = (key: string) => {
    if (upload.sheet) upload.clear();
    const next = columnsOf(key);
    setTableKey(key);
    setMode(resolveImportWriteMode(next));
    setPicked({});
    setView("file");
  };

  const matchedProfile =
    upload.checked?.answer.profile_match ?? plan.saved ?? null;
  const create = () =>
    upload.create(
      save.mode === "none"
        ? undefined
        : {
            mode: save.mode,
            profile_name:
              save.name.trim() ||
              matchedProfile?.profile_name ||
              (table ? names.table(table) : tableKey),
            profile_id:
              save.mode === "update" ? (matchedProfile?.id ?? null) : null,
          },
    );

  const canUpdate =
    Boolean(table?.import?.allow_upsert) &&
    resolveImportIdentityColumns(table).length > 0;
  const now: View | "result" = upload.showRun
    ? "result"
    : dryRun && upload.reopened
      ? "check"
      : sheet
        ? view
        : "file";
  const steps = (["file", "match", "check", "result"] as const).map(
    (key, index, all) => ({
      key,
      label: t(`steps.${key}`),
      done: all.indexOf(now) > index,
      go:
        now !== "result" &&
        !working &&
        sheet &&
        key !== "result" &&
        (key !== "check" || dryRun)
          ? () => setView(key as View)
          : undefined,
    }),
  );
  const busyText =
    busy === "read"
      ? t("busy.reading")
      : busy
        ? t("busy.checking", { count: sheet?.rows.length ?? 0 })
        : run.opening
          ? t("busy.opening")
          : null;
  const total = dryRun?.total_rows ?? 0;
  const openHref = back ?? href(`/resources/${table?.key ?? tableKey}`);
  const kit: FieldKit = {
    label: (target) => {
      const field = byTarget.get(target);
      return field ? label(field) : target;
    },
    value: (row, target, fixed) => {
      const fill = fillOf(plan.rules, target);
      const inFile =
        fill.kind === "column"
          ? String(sheet?.rows[row - 1]?.[fill.column] ?? "").trim()
          : fill.kind === "same"
            ? fill.value
            : "";
      return (fixed ? sheet?.fixes[row]?.[target] : undefined) ?? inFile;
    },
    who: (row) =>
      sheet?.read.headers
        .map((name) => String(sheet.rows[row - 1]?.[name] ?? "").trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(" · ") ?? "",
    check: problems.check,
    required: (target) => Boolean(byTarget.get(target)?.required),
    choices: (target) => choicesOf(byTarget.get(target)?.column),
    control: (target, props) => {
      const field = byTarget.get(target);
      const linked = field
        ? linkedResource(registry.resources ?? [], field.column)
        : null;
      if (!field || !linked) return null;
      return (
        <RecordPicker
          column={field.column}
          target={linked}
          filters={referenceFilters(linked, table, owner, plan.rules)}
          label={label(field)}
          value={props.value}
          onChange={props.onChange}
        />
      );
    },
  };
  const why = (
    codes: { code: string; field: string | null; message?: string | null }[],
  ) =>
    codes
      .map((issue) =>
        issue.field && t.has(`problems.any.${issue.code}`)
          ? t(`problems.any.${issue.code}`, { field: kit.label(issue.field) })
          : words.problem(issue.code, issue.message),
      )
      .join(" · ");
  const leftOut = (
    <LeftOutCard
      rows={upload.leftOut}
      headings={sheet?.read.headers ?? []}
      name={sheet?.name ?? "upload"}
      why={(entry) => why(entry.issues)}
    />
  );

  return (
    <Screen data-testid={`${ID}-ready`} className="mx-auto w-full max-w-4xl">
      <PageHead
        title={t("dataTitle")}
        back={back ? { href: back, label: t("back") } : undefined}
        actions={
          can("mappings.read") ? (
            <ActionLink
              href={href("/resources/tabular_import_runs")}
              kind="quiet"
              icon="clock"
            >
              {t("past")}
            </ActionLink>
          ) : null
        }
      />
      <Steps label={t("steps.label")} steps={steps} current={now} />
      <p role="status" className="sr-only">
        {busyText ??
          (dryRun && !upload.showRun ? t("rows.ready", { ready, total }) : "")}
      </p>
      {(error || run.error) && !upload.showRun ? (
        <Notice
          tone="danger"
          role="alert"
          actions={
            sheet && !dryRun ? (
              <ActionButton
                size="sm"
                busy={working}
                onClick={() => void check(sheet)}
              >
                {t("retry")}
              </ActionButton>
            ) : null
          }
        >
          {words.error(error ?? run.error?.error)}
        </Notice>
      ) : null}

      {upload.showRun ? (
        <RunPanel
          state={run}
          shipments={false}
          open={{
            href: openHref,
            label: table
              ? t("openTable", { table: names.table(table) })
              : t("back"),
          }}
          onAgain={restart}
          testId={`${ID}-run`}
        >
          {leftOut}
          <CreatedRecords
            run={run.run}
            registry={registry}
            basePath={basePath}
            returnTo={returnTo ?? null}
          />
          {run.run?.report ? (
            <Technical label={t("report")}>
              <OperationReportViewer
                report={run.run.report}
                appBasePath={basePath}
              />
            </Technical>
          ) : null}
        </RunPanel>
      ) : run.openError ? (
        <OpenFailed
          message={words.openError(run.openError)}
          onRetry={() => void run.reopen()}
          onNew={restart}
        />
      ) : now === "file" ? (
        <Card>
          <div className="flex flex-col gap-4">
            <div className="grid gap-4 md:grid-cols-2">
              <Field label={t("tables.label")} htmlFor="import-table">
                <select
                  className={fieldClasses}
                  value={tableKey}
                  disabled={working}
                  onChange={(event) => pickTable(event.target.value)}
                  data-testid={`${ID}-resource-select`}
                >
                  <option value="" disabled>
                    {t("tables.choose")}
                  </option>
                  {sorted.map((entry) => (
                    <option key={entry.key} value={entry.key}>
                      {names.table(entry)}
                    </option>
                  ))}
                </select>
              </Field>
              {table && canUpdate ? (
                <Field label={t("mode.label")} htmlFor="import-mode">
                  <select
                    className={fieldClasses}
                    value={mode}
                    disabled={working}
                    onChange={(event) =>
                      setMode(event.target.value as typeof mode)
                    }
                    data-testid={`${ID}-write-mode`}
                  >
                    <option value="create">{t("mode.create")}</option>
                    <option value="upsert">{t("mode.upsert")}</option>
                  </select>
                </Field>
              ) : null}
              {table
                ? OWNER_LEVELS.map((level, index) => {
                    const key = ownerColumn(table.scope_columns, level);
                    const column = key
                      ? table.columns?.find((entry) => entry.key === key)
                      : null;
                    const linked = column
                      ? linkedResource(registry.resources ?? [], column)
                      : null;
                    if (
                      !column ||
                      !linked ||
                      (ownerLocked(me, level) && owner[level])
                    )
                      return null;
                    const above = OWNER_LEVELS[index - 1];
                    return (
                      <div
                        key={level}
                        className="flex min-w-0 flex-col gap-1.5"
                      >
                        <span className="font-medium" aria-hidden>
                          {t(`owner.${level}`)}
                        </span>
                        <RecordPicker
                          column={column}
                          target={linked}
                          filters={referenceFilters(linked, table, owner, [])}
                          label={t(`owner.${level}`)}
                          value={owner[level] ?? ""}
                          disabled={
                            working ||
                            ownerLocked(me, level) ||
                            Boolean(
                              above &&
                              ownerColumn(table.scope_columns, above) &&
                              !owner[above],
                            )
                          }
                          onChange={(value) =>
                            setPicked((current) =>
                              pickOwner(current, level, value),
                            )
                          }
                          testId={`${ID}-scope-${level}`}
                        />
                      </div>
                    );
                  })
                : null}
            </div>
            {sheet ? (
              <div className="flex flex-wrap items-center gap-3 rounded-xl bg-ui-highlight p-3">
                <p className="min-w-0 flex-1 basis-48 break-words">
                  <bdi className="font-medium">{sheet.name}</bdi>
                  <span className="block text-[13px] text-ui-subtle">
                    {t("rowCount", { count: sheet.rows.length })}
                  </span>
                </p>
                <ActionButton size="sm" disabled={working} onClick={restart}>
                  {t("another")}
                </ActionButton>
                <ActionButton
                  kind="main"
                  size="sm"
                  busy={working}
                  onClick={() => void check(sheet)}
                >
                  {t("next")}
                </ActionButton>
              </div>
            ) : (
              <FileDrop
                label={t("drop")}
                hint={table ? t("dropHint") : t("tables.first")}
                busy={busyText}
                disabled={!table}
                onFile={(file) => void choose(file, firstSheet?.trim() || null)}
                testId={`${ID}-file-input`}
              />
            )}
          </div>
        </Card>
      ) : now === "match" && sheet ? (
        <>
          <Card
            title={
              open.length
                ? t("match.missing", { count: open.length })
                : t("match.title")
            }
            data-testid={`${ID}-match`}
            aria-busy={working || undefined}
          >
            <div className="flex flex-col gap-4">
              <SheetPicker
                names={sheet.read.workbookSheets}
                value={sheet.read.selectedSheet}
                disabled={working}
                onPick={(name) => void choose(sheet.file, name)}
              />
              {matchedProfile?.profile_name && (!plan.manual || plan.saved) ? (
                <p className="text-ui-subtle">
                  {t("match.saved")}{" "}
                  <bdi className="font-medium text-ui-ink">
                    {matchedProfile.profile_name}
                  </bdi>
                </p>
              ) : null}
              <MatchList
                key={table?.key}
                fields={fields.filter((field) => !field.node)}
                sheet={sheet}
                rules={plan.rules}
                name={(field) => names.column(field.column)}
                disabled={working}
                control={(field, props) => {
                  const linked = linkedResource(
                    registry.resources ?? [],
                    field.column,
                  );
                  return linked ? (
                    <RecordPicker
                      column={field.column}
                      target={linked}
                      filters={referenceFilters(
                        linked,
                        table,
                        owner,
                        plan.rules,
                      )}
                      label={names.column(field.column)}
                      {...props}
                    />
                  ) : null;
                }}
                onRules={(rules) => change(rules)}
              />
              {nodes.map((node) => (
                <section
                  key={node.node_key}
                  aria-label={nodeName(node)}
                  className="flex flex-col gap-2 rounded-xl border border-ui-border p-3"
                >
                  <div className="flex items-center gap-2">
                    <h3 className="min-w-0 flex-1 font-semibold">
                      {nodeName(node)}
                    </h3>
                    <ActionButton
                      size="sm"
                      kind="quiet"
                      disabled={working}
                      aria-label={t("related.remove", { name: nodeName(node) })}
                      onClick={() => {
                        const prefix = `${node.node_key}.`;
                        const fixes = Object.fromEntries(
                          Object.entries(sheet.fixes).map(([row, values]) => [
                            row,
                            Object.fromEntries(
                              Object.entries(values).filter(
                                ([key]) => !key.startsWith(prefix),
                              ),
                            ),
                          ]),
                        ) as Fixes;
                        change(
                          withoutNode(plan.rules, node.node_key),
                          plan.added.filter((key) => key !== node.node_key),
                          fixes,
                        );
                      }}
                      data-testid={`${ID}-related-node-remove-${node.node_key}`}
                    >
                      {t("related.take")}
                    </ActionButton>
                  </div>
                  <MatchList
                    fields={fields.filter(
                      (field) => field.node?.node_key === node.node_key,
                    )}
                    sheet={sheet}
                    rules={plan.rules}
                    name={(field) => names.column(field.column)}
                    disabled={working}
                    control={(field, props) => {
                      const linked = linkedResource(
                        registry.resources ?? [],
                        field.column,
                      );
                      return linked ? (
                        <RecordPicker
                          column={field.column}
                          target={linked}
                          filters={referenceFilters(
                            linked,
                            table,
                            owner,
                            plan.rules,
                          )}
                          label={names.column(field.column)}
                          {...props}
                        />
                      ) : null;
                    }}
                    onRules={(rules) => change(rules)}
                  />
                </section>
              ))}
              {allNodes.length > nodes.length ? (
                <div
                  className="flex flex-wrap items-center gap-2"
                  data-testid={`${ID}-related-node-picker`}
                >
                  <span className="text-ui-subtle">{t("related.add")}</span>
                  {allNodes
                    .filter((node) => !nodes.includes(node))
                    .map((node) => (
                      <ActionButton
                        key={node.node_key}
                        size="sm"
                        icon="plus"
                        disabled={working}
                        onClick={() =>
                          change(plan.rules, [...plan.added, node.node_key])
                        }
                        data-testid={`${ID}-related-node-add`}
                      >
                        {nodeName(node)}
                      </ActionButton>
                    ))}
                </div>
              ) : null}
              <Unused sheet={sheet} rules={plan.rules} />
              <div className="flex flex-wrap items-center gap-2 max-md:[&>*]:flex-1">
                <ActionButton
                  kind="main"
                  busy={busy === "check"}
                  disabled={working || open.length > 0}
                  onClick={() =>
                    void check({ ...sheet, plan: { ...plan, manual: true } })
                  }
                  data-testid={`${ID}-rebuild-review`}
                >
                  {t("columns.check", { count: sheet.rows.length })}
                </ActionButton>
                {can("mappings.write") ? (
                  <ActionLink
                    kind="quiet"
                    href={buildHref(`${basePath}/integrations/mappings/new`, {
                      artifact: "tabular_import",
                      resource: tableKey || undefined,
                      return_to: openHref,
                    })}
                  >
                    {t("match.studio")}
                  </ActionLink>
                ) : null}
              </div>
            </div>
          </Card>
          <Technical label={t("match.preview")}>
            <SpreadsheetPreview
              columns={sheet.read.headers}
              sampleRows={sheet.rows.slice(0, 5)}
              columnLimit={8}
            />
          </Technical>
        </>
      ) : dryRun ? (
        <Card data-testid={`${ID}-review`} aria-busy={working || undefined}>
          <div className="flex flex-col gap-3">
            <div>
              <h2
                ref={heading}
                tabIndex={-1}
                className="text-lg font-semibold outline-none"
              >
                {t("rows.ready", { ready, total })}
              </h2>
              <p className="break-words text-[13px] text-ui-subtle">
                <bdi>{sheet?.name ?? dryRun.source_file_name}</bdi>
                {table ? ` · ${names.table(table)}` : null}
              </p>
            </div>
            <ul className="flex flex-wrap gap-2">
              {dryRun.will_create ? (
                <li>
                  <Chip tone="success">
                    {t("counts.create", { count: dryRun.will_create })}
                  </Chip>
                </li>
              ) : null}
              {dryRun.will_update ? (
                <li>
                  <Chip tone="info">
                    {t("counts.update", { count: dryRun.will_update })}
                  </Chip>
                </li>
              ) : null}
              {dryRun.will_skip ? (
                <li>
                  <Chip>{t("counts.skip", { count: dryRun.will_skip })}</Chip>
                </li>
              ) : null}
              {badRows.length + problems.unnamed ? (
                <li>
                  <Chip tone="danger">
                    {t("counts.fix", {
                      count: badRows.length + problems.unnamed,
                    })}
                  </Chip>
                </li>
              ) : null}
              {(dryRun.related_nodes ?? []).map((node) => (
                <li key={node.node_key}>
                  <Chip>
                    {t("counts.related", {
                      name: nodeName(node),
                      create: node.will_create ?? 0,
                      link: node.will_link ?? 0,
                    })}
                  </Chip>
                </li>
              ))}
            </ul>
            {(dryRun.unresolved_targets ?? []).length ? (
              <Notice
                tone="warning"
                actions={
                  sheet ? (
                    <ActionButton size="sm" onClick={() => setView("match")}>
                      {t("steps.match")}
                    </ActionButton>
                  ) : null
                }
              >
                {t("match.stillMissing", {
                  fields: (dryRun.unresolved_targets ?? [])
                    .map((target) => kit.label(target))
                    .join(t("comma")),
                })}
              </Notice>
            ) : null}
            {problems.rows.size && sheet ? (
              <RowProblems
                problems={problems.rows}
                isFixed={(row) => upload.isFixed(row)}
                numberOf={(row) => sheet.numbers[row - 1] ?? row}
                kit={kit}
                disabled={working}
                onFix={(row, values) =>
                  upload.fix({
                    ...sheet.fixes,
                    [row]: { ...sheet.fixes[row], ...values },
                  })
                }
              />
            ) : null}
            {problems.unnamed ? (
              <p className="text-ui-danger">
                {t("rows.unnamed", { count: problems.unnamed })}
              </p>
            ) : null}
            {(dryRun.blocked_count ?? 0) > 0 && !sheet ? (
              <p>
                {t("rows.chooseAgain", { count: dryRun.blocked_count ?? 0 })}
              </p>
            ) : null}
            {badRows.length && canCreate ? (
              <p className="text-ui-subtle">
                {t("rows.leaveOut", { count: badRows.length })}
              </p>
            ) : null}
            {!ready && !dryRun.blocked_count ? (
              <p>{t("rows.nothing")}</p>
            ) : null}
            <Remarks dryRun={dryRun} name={kit.label} />
            {sheet && canCreate ? (
              <SaveMatching
                save={save}
                onSave={setSave}
                matched={
                  matchedProfile?.id
                    ? (matchedProfile.profile_name ?? "")
                    : null
                }
                known={(
                  upload.checked?.answer.available_profiles ?? []
                ).flatMap((entry) =>
                  entry.profile_name ? [entry.profile_name] : [],
                )}
                disabled={working}
              />
            ) : null}
            <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
              {canCreate ? (
                <ActionButton
                  kind="main"
                  busy={busy === "create" || run.busy === "start"}
                  disabled={working}
                  onClick={() => void create()}
                  data-testid={`${ID}-approve-import`}
                >
                  {t("importRows", { count: ready })}
                </ActionButton>
              ) : null}
              {upload.fixedCount && badRows.length && sheet ? (
                <ActionButton
                  busy={busy === "check"}
                  disabled={working}
                  onClick={() => void upload.check(sheet)}
                  data-testid={`${ID}-rebuild-review`}
                >
                  {t("rows.checkAgain")}
                </ActionButton>
              ) : null}
              <ActionButton
                kind={canCreate ? "line" : "main"}
                disabled={working}
                onClick={restart}
              >
                {t("another")}
              </ActionButton>
            </div>
          </div>
        </Card>
      ) : null}
      {now === "check" ? leftOut : null}
    </Screen>
  );
}

function checkField(
  field: TargetField | undefined,
  value: string,
): string | null {
  if (!field) return null;
  if (!value) return field.required ? "required_field_missing" : null;
  const number = ["number", "integer"].includes(field.column.edit_type ?? "");
  return number && !/^-?\d+(\.\d+)?$/.test(value)
    ? "number_parse_failed"
    : null;
}

function choicesOf(column: UiReadColumn | undefined) {
  if (!column) return null;
  const known = resolveLookupOptions(column);
  const options = known.length ? known : resolveEnumOptions(column);
  return options.length
    ? options.map(({ value, label }) => ({
        value,
        label: label || value.replace(/_/g, " "),
      }))
    : null;
}

type ControlProps = {
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
};

/** One line per field: which column fills it, or one value for every row. Unused optional fields stay folded. */
function MatchList({
  fields,
  sheet,
  rules,
  name,
  disabled,
  control,
  onRules,
}: {
  fields: TargetField[];
  sheet: Sheet<Plan>;
  rules: TabularImportFieldRule[];
  name: (field: TargetField) => string;
  disabled: boolean;
  control: (field: TargetField, props: ControlProps) => React.ReactNode;
  onRules: (rules: TabularImportFieldRule[]) => void;
}) {
  const t = useTranslations("portal.import");
  // Which fields were in view at the start decides the fold, so a line never jumps while it is edited.
  const [first] = React.useState(
    () =>
      new Set(
        fields
          .filter((field) => fillOf(rules, field.target).kind !== "none")
          .map((field) => field.target),
      ),
  );
  const visible = fields.filter((field) => !field.byOwner);
  const sorted = [...visible].sort(
    (a, b) =>
      Number(b.required) - Number(a.required) || name(a).localeCompare(name(b)),
  );
  const top = sorted.filter(
    (field) => field.required || first.has(field.target),
  );
  const rest = sorted.filter((field) => !top.includes(field));
  const line = (field: TargetField) => (
    <MatchLine
      key={field.target}
      field={field}
      label={name(field)}
      sheet={sheet}
      rules={rules}
      disabled={disabled}
      control={control}
      onRules={onRules}
    />
  );
  return (
    <div>
      {top.length ? (
        <ul className="divide-y divide-ui-border border-y border-ui-border">
          {top.map(line)}
        </ul>
      ) : null}
      {rest.length ? (
        <details className="mt-1" open={top.length === 0 || undefined}>
          <summary className="flex min-h-[44px] cursor-pointer items-center font-medium text-ui-muted">
            {t("match.optional", { count: rest.length })}
          </summary>
          <ul className="divide-y divide-ui-border border-y border-ui-border">
            {rest.map(line)}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function MatchLine({
  field,
  label,
  sheet,
  rules,
  disabled,
  control,
  onRules,
}: {
  field: TargetField;
  label: string;
  sheet: Sheet<Plan>;
  rules: TabularImportFieldRule[];
  disabled: boolean;
  control: (field: TargetField, props: ControlProps) => React.ReactNode;
  onRules: (rules: TabularImportFieldRule[]) => void;
}) {
  const t = useTranslations("portal.import");
  const id = React.useId();
  const fill = fillOf(rules, field.target);
  const safe = sanitizeTargetFieldForTestId(field.target);
  const example =
    fill.kind === "column"
      ? (sheet.rows
          .map((row) => String(row[fill.column] ?? "").trim())
          .find(Boolean) ?? "")
      : "";
  const props: ControlProps = {
    value: fill.kind === "same" ? fill.value : "",
    disabled,
    onChange: (value) =>
      onRules(setFill(rules, field.target, { kind: "same", value })),
  };
  const choices = choicesOf(field.column);
  return (
    <li className="grid items-center gap-x-3 gap-y-1.5 py-2.5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.2fr)]">
      <span className="flex min-w-0 flex-wrap items-center gap-2">
        <label htmlFor={id} className="min-w-0 break-words font-medium">
          {label}
        </label>
        {field.required ? (
          <Chip tone={fill.kind === "none" ? "warning" : "neutral"}>
            {t("columns.needed")}
          </Chip>
        ) : null}
      </span>
      <select
        id={id}
        className={fieldClasses}
        disabled={disabled}
        aria-required={field.required || undefined}
        value={
          fill.kind === "column"
            ? `:${fill.column}`
            : fill.kind === "same"
              ? SAME
              : ""
        }
        onChange={(event) => {
          const value = event.target.value;
          onRules(
            setFill(
              rules,
              field.target,
              value === SAME
                ? { kind: "same", value: "" }
                : value
                  ? { kind: "column", column: value.slice(1) }
                  : { kind: "none" },
            ),
          );
        }}
        data-testid={`${ID}-source-${safe}`}
      >
        <option value="">
          {t(field.required ? "columns.choose" : "match.empty")}
        </option>
        <option value={SAME}>{t("match.same")}</option>
        <optgroup label={t("match.fromFile")}>
          {sheet.read.headers.map((name) => (
            <option key={name} value={`:${name}`}>
              {name}
            </option>
          ))}
        </optgroup>
      </select>
      {fill.kind === "same" ? (
        <div className="min-w-0" data-testid={`${ID}-fixed-${safe}`}>
          {control(field, props) ??
            (choices ? (
              <select
                className={fieldClasses}
                aria-label={t("match.valueFor", { field: label })}
                value={props.value}
                disabled={disabled}
                onChange={(event) => props.onChange(event.target.value)}
              >
                <option value="">{t("choices.pick")}</option>
                {choices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className={fieldClasses}
                aria-label={t("match.valueFor", { field: label })}
                value={props.value}
                disabled={disabled}
                onChange={(event) => props.onChange(event.target.value)}
              />
            ))}
        </div>
      ) : (
        <span className="truncate text-[13px] text-ui-subtle">
          <bdi>{example}</bdi>
        </span>
      )}
    </li>
  );
}

function Unused({
  sheet,
  rules,
}: {
  sheet: Sheet<Plan>;
  rules: TabularImportFieldRule[];
}) {
  const t = useTranslations("portal.import");
  const used = new Set(
    rules.flatMap((rule) => (rule.source_column ? [rule.source_column] : [])),
  );
  const left = sheet.read.headers.filter((name) => !used.has(name));
  if (!left.length) return null;
  return (
    <p className="break-words text-ui-subtle">
      {t("match.unused", { count: left.length })}{" "}
      {left.map((name, index) => (
        <React.Fragment key={name}>
          {index ? t("comma") : null}
          <bdi>{name}</bdi>
        </React.Fragment>
      ))}
    </p>
  );
}

/** What the check changed by itself or wants the person to know. Nothing here stops the upload. */
function Remarks({
  dryRun,
  name,
}: {
  dryRun: ResourceImportDryRunSummary;
  name: (target: string) => string;
}) {
  const t = useTranslations("portal.import");
  const words = useUploadWords();
  const warnings = dryRun.warning_diagnostics ?? [];
  const changes = dryRun.automatic_corrections ?? [];
  const show = (value: unknown) =>
    value === null || value === undefined || value === ""
      ? "—"
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  if (!warnings.length && !changes.length) return null;
  return (
    <details>
      <summary className="flex min-h-[44px] cursor-pointer items-center font-medium text-ui-muted">
        {t("remarks.title", { count: warnings.length + changes.length })}
      </summary>
      <ul className="divide-y divide-ui-border border-y border-ui-border">
        {warnings.map((entry, index) => (
          <li key={`w-${index}`} className="break-words py-2">
            {entry.fieldPath ? (
              <span className="font-medium">{name(entry.fieldPath)}: </span>
            ) : null}
            {words.problem(entry.code, entry.message)}
          </li>
        ))}
        {changes.map((entry, index) => (
          <li key={`c-${index}`} className="break-words py-2">
            <span className="font-medium">{name(entry.target_field)}: </span>
            {t.rich("remarks.changed", {
              from: () => <bdi>{show(entry.original_value)}</bdi>,
              to: () => <bdi>{show(entry.converted_value)}</bdi>,
            })}
          </li>
        ))}
      </ul>
    </details>
  );
}

function SaveMatching({
  save,
  onSave,
  matched,
  known,
  disabled,
}: {
  save: Save;
  onSave: (save: Save) => void;
  matched: string | null;
  known: string[];
  disabled: boolean;
}) {
  const t = useTranslations("portal.import");
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <Field label={t("save.label")} htmlFor="import-save">
        <select
          className={fieldClasses}
          value={save.mode}
          disabled={disabled}
          onChange={(event) =>
            onSave({ ...save, mode: event.target.value as Save["mode"] })
          }
          data-testid={`${ID}-profile-mode`}
        >
          <option value="none">{t("save.none")}</option>
          {matched !== null ? (
            <option value="update">
              {t("save.update", { name: matched })}
            </option>
          ) : null}
          <option value="new">{t("save.new")}</option>
        </select>
      </Field>
      {save.mode !== "none" ? (
        <Field
          label={t("save.name")}
          htmlFor="import-save-name"
          hint={
            known.length
              ? t("save.known", { names: known.slice(0, 5).join(t("comma")) })
              : undefined
          }
        >
          <input
            className={fieldClasses}
            value={save.name}
            placeholder={save.mode === "update" ? (matched ?? "") : ""}
            disabled={disabled}
            onChange={(event) => onSave({ ...save, name: event.target.value })}
            data-testid={`${ID}-profile-name`}
          />
        </Field>
      ) : null}
    </div>
  );
}

function CreatedRecords({
  run,
  registry,
  basePath,
  returnTo,
}: {
  run: ReturnType<typeof useUpload>["run"]["run"];
  registry: UiReadRegistry;
  basePath: string;
  returnTo: string | null;
}) {
  const t = useTranslations("portal.import");
  const names = useNames();
  const rows = deriveResourceImportHandoffRows(run, registry);
  if (!rows.length) return null;
  const nameOf = (key: string, fallback: string) => {
    const resource = registry.resources?.find((entry) => entry.key === key);
    return resource ? names.table(resource) : fallback;
  };
  return (
    <Card title={t("records.title")}>
      <ul className="divide-y divide-ui-border">
        {rows.map((row) => {
          const link = buildResourceImportRecordHref(
            basePath,
            row.resource,
            row.id,
            returnTo,
          );
          return (
            <li key={row.key} className="flex items-center gap-3 py-1.5">
              <span className="w-16 shrink-0 text-ui-subtle">
                {t("rows.row", { row: row.rowNumber })}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {nameOf(row.resource, row.label)}
              </span>
              {link ? (
                <ActionLink
                  size="sm"
                  href={link}
                  aria-label={t("records.openOne", {
                    name: nameOf(row.resource, row.label),
                    row: row.rowNumber,
                  })}
                >
                  {t("records.open")}
                </ActionLink>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
