"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient, resolveLookupOptions } from "@masarx/api";
import {
  ActionButton,
  Blank,
  Card,
  Chip,
  Field,
  fieldClasses,
  Notice,
  PageHead,
  Screen,
} from "../../../_kit";
import { usePortal } from "../../../_kit/client";
import { FileDrop } from "./file-drop";
import { LeftOutCard } from "./left-out";
import { RowProblems, type Choice, type FieldKit } from "./row-problems";
import { RunPanel } from "./run-panel";
import {
  cellValue,
  checkRows,
  checkValue,
  lostZero,
  matchHeadings,
  missingFields,
  rowIssues,
  shipmentField,
  SHIPMENT_FIELDS,
  toRowOverrides,
  toRules,
} from "./shipment-file";
import { saveTemplate } from "./template";
import { useUpload, type Sheet } from "./use-upload";
import { useUploadWords } from "./words";

type Matched = Record<string, string>;
type Plan = { columns: Matched; sender: string };

const INPUTS: Record<string, React.InputHTMLAttributes<HTMLInputElement>> = {
  recipient_phone: {
    inputMode: "tel",
    dir: "ltr",
    className: `${fieldClasses} rtl:text-end`,
  },
  recipient_email: {
    inputMode: "email",
    dir: "ltr",
    className: `${fieldClasses} rtl:text-end`,
  },
  cod_amount: { inputMode: "decimal" },
  box_count: { inputMode: "numeric" },
};

/** Upload a file of shipments: choose, fix, create, result. For senders and client admins. */
export function ShipmentUpload() {
  const t = useTranslations("portal.import");
  const words = useUploadWords();
  const { href, scopeType } = usePortal();
  const ui = React.useMemo(() => createUiClient(), []);
  const choosesSender = scopeType === "client";
  const senders = useQuery({
    queryKey: ["portal-import-senders"],
    enabled: choosesSender,
    queryFn: () =>
      ui.listResource("senders", { status: "active" }, 200, 0, {
        key: "name",
        direction: "asc",
      }),
  });
  // The table's own description lists the services; senders may not read the lookup list itself.
  const serviceQuery = useQuery({
    queryKey: ["portal-import-services"],
    queryFn: async () => {
      const table = (await ui.readRegistry()).resources?.find(
        (entry) => entry.key === "shipments",
      );
      const column = table?.columns?.find(
        (entry) => entry.key === "service_type",
      );
      return column ? resolveLookupOptions(column) : [];
    },
  });
  const services: Choice[] = (serviceQuery.data ?? []).map(
    ({ value, label }) => ({
      value,
      label: t.has(`services.${value}`)
        ? t(`services.${value}`)
        : label || value,
    }),
  );
  const serviceNames = (serviceQuery.data ?? []).flatMap(
    ({ value, label, aliases }) => [value, label ?? "", ...(aliases ?? [])],
  );

  const [picked, setPicked] = React.useState("");
  const [columns, setColumns] = React.useState(false);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const senderRows = (senders.data?.items ?? []) as {
    id?: string;
    name?: string;
  }[];
  const senderId =
    picked || (senderRows.length === 1 ? String(senderRows[0]?.id ?? "") : "");

  const upload = useUpload<Plan>({
    request: (sheet) => ({
      resource_key: "shipments",
      write_mode: "create",
      rule_source: "manual",
      rules: toRules(sheet.plan.columns),
      row_overrides: toRowOverrides(sheet.fixes),
      scope_context: choosesSender ? { sender: sheet.plan.sender } : {},
    }),
    judge: (sheet, answer) => {
      const dryRun = answer.dry_run ?? {};
      const own = dryRun.blocked_count
        ? checkRows(sheet.rows, sheet.plan.columns, sheet.fixes, serviceNames)
        : new Map();
      return {
        ...rowIssues(dryRun, own),
        check: (field, value) => checkValue(field, value, serviceNames),
      };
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

  const choose = async (file: File, sheetName: string | null = null) => {
    setColumns(false);
    const next = await upload.read(file, sheetName, (read) => ({
      columns: matchHeadings(read.headers),
      sender: senderId,
    }));
    if (!next) return;
    if (missingFields(next.plan.columns).length) setColumns(true);
    else await upload.check(next);
  };
  const restart = () => {
    setColumns(false);
    upload.clear();
  };

  const checkedRun = upload.checked?.dryRun.run_id;
  React.useEffect(() => {
    if (checkedRun) heading.current?.focus({ preventScroll: true });
  }, [checkedRun]);

  const read = (row: number, field: string, now?: boolean) =>
    cellValue(
      sheet?.rows[row - 1],
      now ? sheet?.fixes[row] : undefined,
      sheet?.plan.columns ?? {},
      field,
    );
  const kit: FieldKit = {
    label: (field) => t(`fields.${field}`),
    hint: (field) =>
      t.has(`hints.${field}`) ? t(`hints.${field}`) : undefined,
    value: read,
    who: (row) =>
      read(row, "recipient_name", true) || read(row, "reference", true),
    check: (field, value) => checkValue(field, value, serviceNames),
    required: (field) => Boolean(shipmentField(field).required),
    choices: (field) =>
      field === "service_type" && services.length ? services : null,
    input: (field) => INPUTS[field] ?? {},
  };
  const noZero = badRows.filter(
    (row) =>
      problems.rows
        .get(row)
        ?.some((issue) => issue.field === "recipient_phone") &&
      lostZero(read(row, "recipient_phone", true)),
  );
  const addZeros = () => {
    if (!sheet) return;
    const fixes = { ...sheet.fixes };
    noZero.forEach((row) => {
      fixes[row] = {
        ...fixes[row],
        recipient_phone: `0${read(row, "recipient_phone", true)}`,
      };
    });
    upload.fix(fixes);
  };

  const total = dryRun?.total_rows ?? 0;
  const senderName = senderRows.find((row) => row.id === senderId)?.name;
  const busyText =
    busy === "read"
      ? t("busy.reading")
      : busy
        ? t("busy.checking", { count: sheet?.rows.length ?? 0 })
        : run.opening
          ? t("busy.opening")
          : null;
  const leftOut = (
    <LeftOutCard
      rows={upload.leftOut}
      headings={sheet?.read.headers ?? []}
      name={sheet?.name ?? "upload"}
      why={(entry) =>
        entry.issues
          .map((issue) => words.problem(issue.code, issue.message))
          .join(" · ")
      }
    />
  );

  return (
    <Screen narrow data-testid="portal-resource-import-ready">
      <PageHead
        title={t("title")}
        back={{
          href: href("/resources/shipments"),
          label: t("backToShipments"),
        }}
      />
      <p role="status" className="sr-only">
        {busyText ??
          (dryRun && !upload.showRun ? t("rows.ready", { ready, total }) : "")}
      </p>

      {upload.showRun ? (
        <RunPanel
          state={run}
          shipments
          open={{
            href: href("/resources/shipments"),
            label: t("openShipments"),
          }}
          onAgain={restart}
          testId="portal-resource-import-run"
        >
          {leftOut}
        </RunPanel>
      ) : run.openError ? (
        <OpenFailed
          message={words.openError(run.openError)}
          onRetry={() => void run.reopen()}
          onNew={restart}
        />
      ) : (
        <>
          {choosesSender ? (
            <Card>
              <Field
                label={t("sender")}
                htmlFor="import-sender"
                error={senders.isError ? t("senderFailed") : undefined}
              >
                <select
                  className={fieldClasses}
                  value={senderId}
                  disabled={working || senders.isPending || upload.reopened}
                  onChange={(event) => {
                    setPicked(event.target.value);
                    if (
                      sheet &&
                      event.target.value &&
                      !missingFields(sheet.plan.columns).length
                    )
                      void upload.check(sheet);
                  }}
                  data-testid="portal-resource-import-scope-sender"
                >
                  <option value="" disabled={Boolean(sheet)}>
                    {senders.isPending ? t("loading") : t("senderChoose")}
                  </option>
                  {senderRows.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.name}
                    </option>
                  ))}
                </select>
              </Field>
              {senders.isError ? (
                <ActionButton
                  className="mt-2"
                  size="sm"
                  icon="refresh"
                  onClick={() => void senders.refetch()}
                >
                  {t("retry")}
                </ActionButton>
              ) : null}
            </Card>
          ) : null}

          {error || run.error ? (
            <Notice
              tone="danger"
              role="alert"
              actions={
                sheet && !dryRun && !columns ? (
                  <ActionButton
                    size="sm"
                    busy={working}
                    onClick={() => void upload.check(sheet)}
                  >
                    {t("retry")}
                  </ActionButton>
                ) : null
              }
            >
              {words.error(error ?? run.error?.error)}
            </Notice>
          ) : null}

          {columns && sheet ? (
            <Columns
              sheet={sheet}
              busy={working}
              onBack={dryRun ? () => setColumns(false) : undefined}
              onSave={async (matched) => {
                if (
                  await upload.check({
                    ...sheet,
                    plan: { ...sheet.plan, columns: matched },
                  })
                )
                  setColumns(false);
              }}
            />
          ) : dryRun && busy !== "read" ? (
            <Card
              data-testid="portal-resource-import-review"
              aria-busy={working || undefined}
            >
              <div className="flex flex-col gap-3">
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-1 basis-60">
                    <h2
                      ref={heading}
                      tabIndex={-1}
                      className="text-lg font-semibold outline-none"
                    >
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
                    <ActionButton
                      size="sm"
                      kind="quiet"
                      icon="columns"
                      disabled={working}
                      onClick={() => setColumns(true)}
                    >
                      {t("columns.open")}
                    </ActionButton>
                  ) : null}
                </div>
                {sheet ? (
                  <SheetPicker
                    names={sheet.read.workbookSheets}
                    value={sheet.read.selectedSheet}
                    disabled={working}
                    onPick={(name) => void choose(sheet.file, name)}
                  />
                ) : null}
                {dryRun.will_skip ? (
                  <p>{t("rows.skip", { count: dryRun.will_skip })}</p>
                ) : null}

                {noZero.length ? (
                  <Notice
                    tone="warning"
                    icon="phone"
                    actions={
                      <ActionButton
                        size="sm"
                        disabled={working}
                        onClick={addZeros}
                      >
                        {t("rows.zeroFix")}
                      </ActionButton>
                    }
                  >
                    {t("rows.zero", { count: noZero.length })}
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
                    {t("rows.chooseAgain", {
                      count: dryRun.blocked_count ?? 0,
                    })}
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

                <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
                  {canCreate ? (
                    <ActionButton
                      kind="main"
                      busy={busy === "create" || run.busy === "start"}
                      disabled={working}
                      onClick={() => void upload.create()}
                      data-testid="portal-resource-import-approve-import"
                    >
                      {t("create", { count: ready })}
                    </ActionButton>
                  ) : null}
                  {upload.fixedCount && badRows.length && sheet ? (
                    <ActionButton
                      busy={busy === "check"}
                      disabled={working}
                      onClick={() => void upload.check(sheet)}
                      data-testid="portal-resource-import-rebuild-review"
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
          ) : (
            <Card>
              <FileDrop
                label={t("drop")}
                hint={
                  choosesSender && !senderId ? t("senderFirst") : t("dropHint")
                }
                busy={busyText}
                disabled={choosesSender && !senderId}
                onFile={(file) => void choose(file)}
                testId="portal-resource-import-file-input"
              />
              <ActionButton
                className="mt-3 max-md:w-full"
                size="sm"
                icon="download"
                onClick={() =>
                  void saveTemplate(`${t("templateName")}.xlsx`).catch(
                    upload.setError,
                  )
                }
              >
                {t("template")}
              </ActionButton>
            </Card>
          )}

          {leftOut}
          {!dryRun && !columns && !busy && !run.opening ? <FileGuide /> : null}
        </>
      )}
    </Screen>
  );
}

export function NotAllowed() {
  const t = useTranslations("portal.import");
  return (
    <Screen narrow data-testid="portal-resource-import-ready">
      <PageHead title={t("title")} />
      <Card>
        <Blank>{t("notAllowed")}</Blank>
      </Card>
    </Screen>
  );
}

export function OpenFailed({
  message,
  onRetry,
  onNew,
}: {
  message: string;
  onRetry: () => void;
  onNew: () => void;
}) {
  const t = useTranslations("portal.import");
  return (
    <Notice
      tone="danger"
      role="alert"
      actions={
        <>
          <ActionButton size="sm" onClick={onRetry}>
            {t("retry")}
          </ActionButton>
          <ActionButton size="sm" onClick={onNew}>
            {t("run.again")}
          </ActionButton>
        </>
      }
    >
      {message}
    </Notice>
  );
}

export function SheetPicker({
  names,
  value,
  disabled,
  onPick,
}: {
  names: string[];
  value: string;
  disabled: boolean;
  onPick: (name: string) => void;
}) {
  const t = useTranslations("portal.import");
  if (names.length < 2) return null;
  return (
    <Field label={t("sheet")} htmlFor="import-sheet" className="max-w-xs">
      <select
        className={fieldClasses}
        value={value}
        disabled={disabled}
        onChange={(event) => onPick(event.target.value)}
        data-testid="portal-resource-import-sheet-select"
      >
        {names.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Which column of the file is what. Opens by itself only when something needed was not recognised. */
function Columns({
  sheet,
  busy,
  onBack,
  onSave,
}: {
  sheet: Sheet<Plan>;
  busy: boolean;
  onBack?: () => void;
  onSave: (matched: Matched) => void;
}) {
  const t = useTranslations("portal.import");
  const [matched, setMatched] = React.useState(sheet.plan.columns);
  const missing = missingFields(matched);
  const example = (key: string) =>
    sheet.rows
      .map((row) => String(row[matched[key] ?? ""] ?? "").trim())
      .find(Boolean) ?? "";
  return (
    <Card
      title={t("columns.title")}
      data-testid="portal-resource-import-columns"
    >
      <p className="mb-3 break-words text-ui-subtle">
        <bdi>{sheet.name}</bdi>
      </p>
      {missing.length ? (
        <p className="mb-3">
          {t("columns.missing", { count: missing.length })}
        </p>
      ) : null}
      <ul className="divide-y divide-ui-border border-y border-ui-border">
        {SHIPMENT_FIELDS.map((field) => (
          <li
            key={field.key}
            className="grid items-center gap-x-3 gap-y-1.5 py-2.5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)]"
          >
            <span className="flex flex-wrap items-center gap-2">
              <label
                htmlFor={`import-column-${field.key}`}
                className="font-medium"
              >
                {t(`fields.${field.key}`)}
              </label>
              {field.required && !matched[field.key] ? (
                <Chip tone="warning">{t("columns.needed")}</Chip>
              ) : null}
            </span>
            <select
              id={`import-column-${field.key}`}
              className={fieldClasses}
              value={matched[field.key] ?? ""}
              onChange={(event) => {
                const name = event.target.value;
                setMatched((current) => {
                  const rest = Object.fromEntries(
                    Object.entries(current).filter(
                      ([key, value]) => key !== field.key && value !== name,
                    ),
                  );
                  return name ? { ...rest, [field.key]: name } : rest;
                });
              }}
            >
              <option value="">
                {t(field.required ? "columns.choose" : "columns.none")}
              </option>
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
        <ActionButton
          kind="main"
          busy={busy}
          disabled={missing.length > 0}
          onClick={() => onSave(matched)}
        >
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
          <div
            key={field.key}
            className="flex flex-wrap gap-x-3 gap-y-0.5 py-2"
          >
            <dt className="w-44 shrink-0 break-all font-mono text-[13px] leading-5">
              <bdi>{field.key}</bdi>
            </dt>
            <dd className="min-w-0 flex-1 basis-40">
              {t(`fields.${field.key}`)}
              {field.required ? (
                <> <Chip className="ms-1 h-5 px-2">{t("guide.needed")}</Chip></>
              ) : null}
              {t.has(`hints.${field.key}`) ? (
                <span className="block text-[13px] text-ui-subtle">
                  {t(`hints.${field.key}`)}
                </span>
              ) : null}
            </dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
