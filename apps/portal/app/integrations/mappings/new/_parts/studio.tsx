"use client";

import * as React from "react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import type { MappingArtifact, MappingDiagnostic } from "@masarx/api";
import { formatUiError } from "@masarx/ui/client";
import { MappingTestPanel } from "../../../../../../../packages/ui/src/mapping-studio/mapping-test-panel";
import {
  parseJsonText,
  stringifyPretty,
  summarizeReview,
} from "../../../../../../../packages/ui/src/mapping-studio/utils";
import {
  buildResourceLookupComboboxOptions,
  useResourceLookupOptions,
} from "../../../../../../../packages/ui/src/resource-lookup-utils";
import { formatReferenceValue } from "../../../../../../../packages/ui/src/resource-utils";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Chip,
  Facts,
  Field,
  fieldClasses,
  Icon,
  Notice,
  PageHead,
  Screen,
  Split,
  Technical,
} from "../../../../_kit";
import { usePortal } from "../../../../_kit/client";
import { Steps } from "../../../../_kit/steps";
import { FileDrop } from "../../../../imports/new/_parts/file-drop";
import { useNames } from "../../../../imports/new/_parts/names";
import { uploadErrorKey } from "../../../../imports/new/_parts/words";
import {
  ARTIFACTS,
  columnOf,
  sendsOut,
  useStudio,
  type SaveLock,
  type SourceType,
  type Studio,
  type StudioContext,
  type StudioStep,
} from "./use-studio";
import { WRITES } from "../../mappings-page";

const SpreadsheetPreview = dynamic(() =>
  import("../../../../../../../packages/ui/src/mapping-studio/spreadsheet-preview").then(
    (mod) => ({ default: mod.SpreadsheetPreview }),
  ),
);
const OpenApiOperationPreview = dynamic(() =>
  import("../../../../../../../packages/ui/src/mapping-studio/openapi-operation-preview").then(
    (mod) => ({ default: mod.OpenApiOperationPreview }),
  ),
);
const OperationReportViewer = dynamic(() =>
  import("../../../../../../../packages/ui/src/mapping-studio/operation-report-viewer").then(
    (mod) => ({ default: mod.OperationReportViewer }),
  ),
);

const ID = "portal-mapping-studio";
const STEPS: StudioStep[] = ["source", "match", "check", "save"];
const TEMPLATES = {
  resource: "workflow_templates",
  labelKeys: ["name"],
  limit: 200,
};
// Code, not prose, so these stay as they are in every language.
const EXAMPLES: Partial<Record<SourceType, string>> = {
  json: '{ "event": { "id": "1001" }, "customer": { "name": "" } }',
  curl: "curl -X POST https://example.com/orders -H 'content-type: application/json' -d '{ }'",
  openapi: '{ "openapi": "3.0.0", "paths": { } }',
};
const area = `${fieldClasses} py-2 font-mono text-[13px]`;

export type MappingStudioProps = {
  artifact: MappingArtifact;
  context: StudioContext;
};

/** Another connection in the address starts the studio again, but a save that is under way still blocks a second one. */
export function MappingStudio(props: MappingStudioProps) {
  const held = React.useRef(false);
  const [saving, setSaving] = React.useState(false);
  const lock = React.useMemo<SaveLock>(
    () => ({
      take: () => {
        if (held.current) return false;
        held.current = true;
        setSaving(true);
        return true;
      },
      free: () => {
        held.current = false;
        setSaving(false);
      },
    }),
    [],
  );
  return (
    <Form
      key={JSON.stringify([props.artifact, props.context])}
      {...props}
      lock={lock}
      saving={saving}
    />
  );
}

function Form({
  artifact,
  context,
  lock,
  saving,
}: MappingStudioProps & {
  lock: SaveLock;
  saving: boolean;
}) {
  const t = useTranslations("portal.mapping");
  const names = useNames();
  const { href, basePath, can } = usePortal();
  const studio = useStudio({ artifact, context, lock });
  const { step, busy } = studio;
  const workflow = useWorkflow(studio);
  const heading = React.useRef<HTMLDivElement>(null);
  const first = React.useRef(true);
  React.useEffect(() => {
    if (first.current) first.current = false;
    else heading.current?.focus({ preventScroll: true });
  }, [step]);

  const done = Boolean(studio.saved && studio.saved.ok !== false);
  const open = (key: StudioStep) =>
    key === "source" ||
    (key === "match" && (studio.rules.length > 0 || studio.paths.length > 0)) ||
    (key === "check" && Boolean(studio.answer)) ||
    (key === "save" && Boolean(studio.answer?.review) && studio.blocking === 0);
  const steps = STEPS.map((key, index) => ({
    key,
    label: t(`steps.${key}`),
    done: done || STEPS.indexOf(step) > index,
    go: !busy && open(key) ? () => studio.setStep(key) : undefined,
  }));
  const targetName = studio.resource
    ? t.has(`often.${studio.resource.key}`)
      ? t(`often.${studio.resource.key}`)
      : names.table(studio.resource)
    : "";

  return (
    <Screen data-testid={`${ID}-ready`}>
      <PageHead
        title={t("newTitle")}
        back={{ href: href("/integrations/mappings"), label: t("backToList") }}
        actions={
          can("mappings.read") ? (
            <ActionLink href={href("/resources/mapping_operation_reports")}>
              {t("past")}
            </ActionLink>
          ) : null
        }
      />
      <Steps label={t("steps.label")} steps={steps} current={step} />
      <p role="status" className="sr-only">
        {busy ? t(`busy.${busy}`) : ""}
      </p>
      {step === "source" && !WRITES.some(can) ? (
        <Notice tone="info" icon="key">
          {t("save.notAllowed")}
        </Notice>
      ) : null}
      {studio.error ? <Failure error={studio.error} /> : null}
      {studio.registry.isError ? (
        <Notice
          tone="danger"
          role="alert"
          actions={
            <ActionButton
              size="sm"
              icon="refresh"
              onClick={() => void studio.registry.refetch()}
            >
              {t("retry")}
            </ActionButton>
          }
        >
          {t("errors.lists")}
        </Notice>
      ) : null}
      <div ref={heading} tabIndex={-1} className="outline-none">
        {step === "source" ? (
          <div className="mx-auto max-w-3xl">
            <Source studio={studio} workflow={workflow} />
          </div>
        ) : (
          <Split
            main={
              step === "match" ? (
                <Match studio={studio} />
              ) : step === "check" ? (
                <Check studio={studio} />
              ) : (
                <Save
                  studio={studio}
                  saving={saving}
                  basePath={basePath}
                  workflowLabels={workflow.labels}
                />
              )
            }
            side={
              <Card
                title={t("steps.source")}
                actions={
                  <ActionButton
                    size="sm"
                    kind="quiet"
                    disabled={busy !== null}
                    onClick={() => studio.setStep("source")}
                  >
                    {t("change")}
                  </ActionButton>
                }
              >
                <Facts
                  items={[
                    {
                      label: t("source.what"),
                      value: t(`artifacts.${studio.artifact}`),
                    },
                    studio.artifact === "tabular_import"
                      ? { label: t("source.file"), value: studio.text }
                      : {
                          label: t("source.type"),
                          value: t(`types.${studio.type}`),
                        },
                    ...(targetName
                      ? [{ label: t("source.creates"), value: targetName }]
                      : []),
                    ...(workflow.name
                      ? [{ label: t("source.runs"), value: workflow.name }]
                      : []),
                  ]}
                />
              </Card>
            }
          />
        )}
      </div>
      {/* Stays mounted: a test in progress must survive moving between the steps. */}
      {studio.artifact === "webhook_inbound" && context.webhookSourceId ? (
        <div hidden={step !== "save"}>
          <MappingTestPanel
            key={context.webhookSourceId}
            sourceId={context.webhookSourceId}
            payloadText={studio.text}
            savedRevision={studio.testRevision}
            onEligibilityChange={studio.setTesting}
            appBasePath={basePath}
          />
        </div>
      ) : null}
    </Screen>
  );
}

function Failure({ error }: { error: unknown }) {
  const t = useTranslations("portal.mapping");
  const upload = useTranslations("portal.import");
  const key = error instanceof SyntaxError ? "json" : uploadErrorKey(error);
  const message =
    key === "json"
      ? t("errors.json")
      : key === "other" || key === "blocked"
        ? t("errors.other")
        : upload(`errors.${key}`);
  const said = key === "other" ? formatUiError(error, "") : "";
  return (
    <Notice tone="danger" role="alert">
      <p>{message}</p>
      {said ? (
        <details className="mt-1">
          <summary className="cursor-pointer text-[13px]">
            {t("errors.said")}
          </summary>
          <p dir="auto" className="break-words text-[13px]">
            {said}
          </p>
        </details>
      ) : null}
    </Notice>
  );
}

/** The workflow that starts after each record. The full settings stay editable as text for what the two lists cannot say. */
function useWorkflow(studio: Studio) {
  const lookup = useResourceLookupOptions(
    TEMPLATES,
    studio.artifact !== "tabular_import",
  );
  let binding: Record<string, unknown> | null = null;
  try {
    const value = parseJsonText<unknown>(studio.workflowText, {});
    if (value && typeof value === "object" && !Array.isArray(value))
      binding = value as Record<string, unknown>;
  } catch {
    // Text that is not finished yet stays in its box to be corrected.
  }
  const id =
    typeof binding?.workflow_template_id === "string"
      ? binding.workflow_template_id
      : "";
  const options = buildResourceLookupComboboxOptions({
    items: lookup.items,
    selectedValue: id,
    fallbackLabel: formatReferenceValue(id),
  });
  const labels = new Map(options.map(({ value, label }) => [value, label]));
  const pick = (next: string) => {
    const rest = { ...binding };
    delete rest.mode;
    delete rest.workflow_template_id;
    studio.setWorkflowText(
      stringifyPretty(
        next
          ? { ...binding, mode: "attach_existing", workflow_template_id: next }
          : rest,
      ),
    );
  };
  return {
    binding,
    id,
    options,
    labels,
    lookup,
    pick,
    name: id ? (labels.get(id) ?? "") : "",
  };
}

function Source({
  studio,
  workflow,
}: {
  studio: Studio;
  workflow: ReturnType<typeof useWorkflow>;
}) {
  const t = useTranslations("portal.mapping");
  const upload = useTranslations("portal.import");
  const names = useNames();
  const { artifact, busy, type } = studio;
  const table = artifact === "tabular_import";
  const off = busy !== null;
  const listName = (entry: Studio["resources"][number]) => {
    const name = t.has(`often.${entry.key}`)
      ? t(`often.${entry.key}`)
      : names.table(entry);
    return name.charAt(0).toUpperCase() + name.slice(1);
  };
  const sorted = [...studio.resources].sort((a, b) =>
    listName(a).localeCompare(listName(b)),
  );
  // The product knows over two hundred lists; the few people send data to come first.
  const targets = [
    { key: "usual", rows: sorted.filter((entry) => t.has(`often.${entry.key}`)) },
    { key: "others", rows: sorted.filter((entry) => !t.has(`often.${entry.key}`)) },
  ].filter((group) => group.rows.length > 0);
  const ready = table
    ? studio.columns.length > 0
    : studio.text.trim().length > 0 ||
      (type === "json" && studio.requestText.trim() !== "{}");
  return (
    <Card>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !off) void studio.readSource();
        }}
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Field label={t("source.what")} htmlFor="mapping-artifact">
            <select
              className={fieldClasses}
              value={artifact}
              disabled={off}
              onChange={(event) =>
                studio.setArtifact(event.target.value as MappingArtifact)
              }
            >
              {ARTIFACTS.map((value) => (
                <option key={value} value={value}>
                  {t(`artifacts.${value}`)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("source.creates")} htmlFor="mapping-target">
            <select
              className={fieldClasses}
              value={studio.target}
              disabled={off || studio.registry.isPending}
              onChange={(event) => studio.setTarget(event.target.value)}
            >
              <option value="">
                {studio.registry.isPending ? t("loading") : t("source.choose")}
              </option>
              {targets.map((group) => (
                <optgroup key={group.key} label={t(`source.${group.key}`)}>
                  {group.rows.map((entry) => (
                    <option key={entry.key} value={entry.key}>
                      {listName(entry)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </Field>
          {artifact === "integration_plugin" ? (
            <Field label={t("source.direction")} htmlFor="mapping-kind">
              <select
                className={fieldClasses}
                value={studio.kind}
                disabled={off}
                onChange={(event) =>
                  studio.setKind(event.target.value as Studio["kind"])
                }
              >
                <option value="webhook">{t("source.in")}</option>
                <option value="api">{t("source.out")}</option>
              </select>
            </Field>
          ) : null}
          {!table ? (
            <>
              <Field label={t("source.type")} htmlFor="mapping-type">
                <select
                  className={fieldClasses}
                  value={type}
                  disabled={off}
                  onChange={(event) =>
                    studio.setType(event.target.value as SourceType)
                  }
                >
                  {(["json", "curl", "openapi"] as const).map((value) => (
                    <option key={value} value={value}>
                      {t(`types.${value}`)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                label={t("source.runs")}
                htmlFor="mapping-workflow"
                hint={
                  workflow.lookup.error ? t("source.noWorkflows") : undefined
                }
              >
                <select
                  className={fieldClasses}
                  value={workflow.id}
                  disabled={off || !workflow.binding || workflow.lookup.loading}
                  onChange={(event) => workflow.pick(event.target.value)}
                >
                  <option value="">{t("source.nothing")}</option>
                  {workflow.options.map(({ value, label }) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
            </>
          ) : null}
        </div>

        {table ? (
          <>
            <FileDrop
              label={
                studio.columns.length ? t("source.another") : upload("drop")
              }
              hint={studio.columns.length ? studio.text : upload("dropHint")}
              busy={busy === "file" ? t("busy.file") : null}
              disabled={off}
              onFile={(file) => void studio.openFile(file)}
              testId={`${ID}-file`}
            />
            {studio.columns.length ? (
              <details>
                <summary className="flex min-h-[44px] cursor-pointer items-center font-medium text-ui-muted">
                  {upload("match.preview")}
                </summary>
                <SpreadsheetPreview
                  columns={studio.columns}
                  sampleRows={studio.rows}
                  columnLimit={8}
                />
              </details>
            ) : null}
          </>
        ) : (
          <Field label={t(`paste.${type}`)} htmlFor="mapping-text">
            <textarea
              dir="ltr"
              rows={8}
              className={area}
              spellCheck={false}
              value={studio.text}
              placeholder={EXAMPLES[type]}
              disabled={off}
              onChange={(event) => studio.setText(event.target.value)}
            />
          </Field>
        )}

        <details>
          <summary className="flex min-h-[44px] cursor-pointer items-center font-medium text-ui-muted">
            {t("advanced.title")}
          </summary>
          <div className="flex flex-col gap-4 pt-1">
            {sendsOut(artifact, studio.kind) ? (
              <Field label={t("advanced.request")} htmlFor="mapping-request">
                <textarea
                  dir="ltr"
                  rows={6}
                  className={area}
                  spellCheck={false}
                  value={studio.requestText}
                  disabled={off}
                  onChange={(event) =>
                    studio.setRequestText(event.target.value)
                  }
                />
              </Field>
            ) : null}
            <Field label={t("advanced.fields")} htmlFor="mapping-schema">
              <textarea
                dir="ltr"
                rows={6}
                className={area}
                spellCheck={false}
                value={studio.schemaText}
                disabled={off}
                onChange={(event) => studio.setSchemaText(event.target.value)}
              />
            </Field>
            {!table ? (
              <Field label={t("advanced.workflow")} htmlFor="mapping-binding">
                <textarea
                  dir="ltr"
                  rows={4}
                  className={area}
                  spellCheck={false}
                  value={studio.workflowText}
                  disabled={off}
                  onChange={(event) =>
                    studio.setWorkflowText(event.target.value)
                  }
                />
              </Field>
            ) : null}
          </div>
        </details>
        <div className="flex max-md:[&>*]:flex-1">
          <ActionButton
            type="submit"
            kind={ready ? "main" : "line"}
            busy={busy === "read"}
            disabled={off || !ready || studio.registry.isPending}
          >
            {t("next")}
          </ActionButton>
        </div>
      </form>
    </Card>
  );
}

const OTHER = "=other";

/** A list of what is known, with a way to type what is not. */
function PickOrType({
  label,
  options,
  value,
  none,
  typed,
  disabled,
  onChange,
}: {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  none: string;
  typed: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const known = options.some((option) => option.value === value);
  const [typing, setTyping] = React.useState(false);
  const other = typing || (Boolean(value) && !known);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <select
        className={fieldClasses}
        aria-label={label}
        disabled={disabled}
        value={other ? OTHER : value}
        onChange={(event) => {
          setTyping(event.target.value === OTHER);
          if (event.target.value !== OTHER) onChange(event.target.value);
        }}
      >
        <option value="">{none}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
        <option value={OTHER}>{typed}</option>
      </select>
      {other ? (
        <input
          dir="ltr"
          className={`${fieldClasses} font-mono text-[13px]`}
          aria-label={typed}
          spellCheck={false}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : null}
    </div>
  );
}

const showPath = (path: string) => columnOf(path) ?? path.replace(/^\$\.?/, "");

function Match({ studio }: { studio: Studio }) {
  const t = useTranslations("portal.mapping");
  const names = useNames();
  const { rules, paths, busy } = studio;
  const off = busy !== null;
  const fields = Object.keys(
    (studio.schema?.properties as Record<string, unknown> | undefined) ?? {},
  ).map((key) => {
    const column = studio.resource?.columns?.find((entry) => entry.key === key);
    return {
      value: key,
      label: column ? names.column(column) : key.replace(/_/g, " "),
    };
  });
  fields.sort((a, b) => a.label.localeCompare(b.label));
  const uses = new Map<string, number>();
  rules.forEach((rule) =>
    uses.set(
      rule.target_field.trim(),
      (uses.get(rule.target_field.trim()) ?? 0) + 1,
    ),
  );
  const known = new Set(paths);
  const pathOf = (rule: Studio["rules"][number]) =>
    rule.source_path ??
    (rule.source_column ? `column:${rule.source_column}` : "");
  const lines = [
    ...paths.flatMap((path) => {
      const own = rules.flatMap((rule, index) =>
        pathOf(rule) === path ? [{ path, index }] : [],
      );
      return own.length ? own : [{ path, index: -1 }];
    }),
    ...rules.flatMap((rule, index) =>
      known.has(pathOf(rule)) ? [] : [{ path: pathOf(rule), index }],
    ),
  ];
  const doubtful = lines.filter(
    ({ index }) => index >= 0 && resultOf(rules[index]!, uses) === "check",
  );
  const nameOf = (key: string) =>
    fields.find((field) => field.value === key)?.label ?? key;

  return (
    <>
      {doubtful.length ? (
        <Notice tone="warning">
          {t("match.look", {
            count: doubtful.length,
            fields: doubtful
              .map(({ index }) => nameOf(rules[index]!.target_field))
              .join(t("comma")),
          })}
        </Notice>
      ) : null}
      <Card flush data-testid={`${ID}-match`}>
        {lines.length ? (
          <>
            <div
              aria-hidden
              className="hidden gap-3 border-b border-ui-border px-4 py-2 text-[13px] text-ui-subtle md:grid md:grid-cols-[minmax(0,1fr)_minmax(0,0.6fr)_minmax(0,1.5fr)_5.5rem]"
            >
              <span>{t("match.yours")}</span>
              <span>{t("match.example")}</span>
              <span>{t("match.goesTo")}</span>
              <span>{t("match.result")}</span>
            </div>
            <ul className="divide-y divide-ui-border">
              {lines.map(({ path, index }) => {
                const rule = index >= 0 ? rules[index]! : null;
                const free = rule !== null && !known.has(path);
                const result = rule ? resultOf(rule, uses) : "unused";
                const more = (rule?.source_paths?.length ?? 1) - 1;
                return (
                  <li
                    key={index >= 0 ? `rule-${index}` : path}
                    className="grid items-center gap-x-3 gap-y-2 px-4 py-2.5 md:grid-cols-[minmax(0,1fr)_minmax(0,0.6fr)_minmax(0,1.5fr)_5.5rem]"
                  >
                    {free ? (
                      <PickOrType
                        label={t("match.yours")}
                        options={paths.map((value) => ({
                          value,
                          label: showPath(value),
                        }))}
                        value={path}
                        none={t("match.chooseSource")}
                        typed={t("match.typeSource")}
                        disabled={off}
                        onChange={(value) =>
                          studio.setRule(index, { path: value })
                        }
                      />
                    ) : (
                      <span className="min-w-0 break-all font-mono text-[13px]">
                        <bdi>{showPath(path)}</bdi>
                        {more > 0 ? (
                          <span className="block font-sans text-ui-subtle">
                            {t("match.more", { count: more })}
                          </span>
                        ) : null}
                      </span>
                    )}
                    <span className="min-w-0 truncate text-ui-muted max-md:text-[13px]">
                      <bdi>{studio.example(path)}</bdi>
                    </span>
                    <PickOrType
                      label={t("match.goesToFor", { name: showPath(path) })}
                      options={fields}
                      value={rule?.target_field ?? ""}
                      none={t("match.notUsed")}
                      typed={t("match.typeTarget")}
                      disabled={off}
                      onChange={(value) => {
                        if (index < 0) {
                          if (value) studio.addRule(path, value);
                        } else if (value || free)
                          studio.setRule(index, { target: value });
                        else studio.removeRule(index);
                      }}
                    />
                    <span className="flex items-center gap-1">
                      <Chip
                        tone={
                          result === "matched"
                            ? "success"
                            : result === "unused"
                              ? "neutral"
                              : "warning"
                        }
                      >
                        {t(`match.results.${result}`)}
                      </Chip>
                      {free ? (
                        <ActionButton
                          size="sm"
                          kind="quiet"
                          disabled={off}
                          aria-label={t("match.remove", {
                            name: nameOf(rule.target_field) || showPath(path),
                          })}
                          onClick={() => studio.removeRule(index)}
                        >
                          <Icon name="x" />
                        </ActionButton>
                      ) : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </>
        ) : (
          <Blank>{t("match.nothing")}</Blank>
        )}
      </Card>
      {sendsOut(studio.artifact, studio.kind) && studio.contract ? (
        <OpenApiOperationPreview normalizedContract={studio.contract} />
      ) : null}
      <div className="flex flex-wrap gap-2">
        <ActionButton
          kind="main"
          busy={busy === "check"}
          disabled={off}
          onClick={() => void studio.check()}
        >
          {t("match.check")}
        </ActionButton>
        <ActionButton disabled={off} onClick={() => studio.setStep("source")}>
          {t("back")}
        </ActionButton>
        <ActionButton
          kind="quiet"
          icon="plus"
          disabled={off}
          onClick={() => studio.addRule()}
        >
          {t("match.add")}
        </ActionButton>
      </div>
    </>
  );
}

function resultOf(
  rule: Studio["rules"][number],
  uses: Map<string, number>,
): "matched" | "check" | "twice" | "unfinished" {
  const target = rule.target_field.trim();
  if (!target || !(rule.source_path || rule.source_column)) return "unfinished";
  if ((uses.get(target) ?? 0) > 1) return "twice";
  return typeof rule.confidence === "number" && rule.confidence < 0.7
    ? "check"
    : "matched";
}

function Check({ studio }: { studio: Studio }) {
  const t = useTranslations("portal.mapping");
  const names = useNames();
  const { blocking, warnings, coercions } = summarizeReview(
    studio.answer?.review,
  );
  const count = Math.max(studio.blocking, blocking.length);
  const nameOf = (key: string) => {
    const column = studio.resource?.columns?.find((entry) => entry.key === key);
    return column ? names.column(column) : showPath(key);
  };
  const line = (entry: MappingDiagnostic, index: number) => (
    <li key={`${entry.code}-${entry.fieldPath}-${index}`} className="py-2.5">
      <p className="break-words font-medium">
        {entry.fieldPath ? <bdi>{nameOf(entry.fieldPath)}: </bdi> : null}
        {t.has(`problems.${entry.code}`) ? (
          t(`problems.${entry.code}`)
        ) : (
          <span dir="auto">{entry.message}</span>
        )}
      </p>
      {!t.has(`problems.${entry.code}`) && entry.recommended_fix ? (
        <p dir="auto" className="break-words text-[13px] text-ui-subtle">
          {entry.recommended_fix}
        </p>
      ) : null}
    </li>
  );
  return (
    <>
      <Card
        title={count ? t("check.fix", { count }) : t("check.good")}
        data-testid={`${ID}-review`}
      >
        <div className="flex flex-col gap-3">
          {blocking.length ? (
            <ul className="divide-y divide-ui-border border-y border-ui-border text-ui-danger">
              {blocking.map(line)}
            </ul>
          ) : null}
          {warnings.length ? (
            <details open={!count || undefined}>
              <summary className="flex min-h-[44px] cursor-pointer items-center font-medium text-ui-muted">
                {t("check.warnings", { count: warnings.length })}
              </summary>
              <ul className="divide-y divide-ui-border border-y border-ui-border">
                {warnings.map(line)}
              </ul>
            </details>
          ) : null}
          {coercions.length ? (
            <details>
              <summary className="flex min-h-[44px] cursor-pointer items-center font-medium text-ui-muted">
                {t("check.changes", { count: coercions.length })}
              </summary>
              <ul className="divide-y divide-ui-border border-y border-ui-border">
                {coercions.map((entry, index) => (
                  <li
                    key={`${entry.target_field}-${index}`}
                    className="break-words py-2.5"
                  >
                    <span className="font-medium">
                      {nameOf(entry.target_field)}:{" "}
                    </span>
                    {t("check.change", {
                      from: kindWord(t, entry.original_type),
                      to: kindWord(t, entry.converted_type),
                    })}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
            {count ? (
              <ActionButton kind="main" onClick={() => studio.setStep("match")}>
                {t("check.back")}
              </ActionButton>
            ) : (
              <>
                <ActionButton
                  kind="main"
                  disabled={!studio.answer?.review}
                  onClick={() => studio.setStep("save")}
                >
                  {t("next")}
                </ActionButton>
                <ActionButton onClick={() => studio.setStep("match")}>
                  {t("back")}
                </ActionButton>
              </>
            )}
          </div>
        </div>
      </Card>
      <Technical label={t("technical")}>
        <h3 className="py-2 font-medium">{t("check.saved")}</h3>
        <Code value={studio.runtime} label={t("check.saved")} />
        {sendsOut(studio.artifact, studio.kind) ? (
          <>
            <h3 className="py-2 font-medium">{t("advanced.request")}</h3>
            <Code value={studio.requestText} label={t("advanced.request")} />
          </>
        ) : null}
      </Technical>
    </>
  );
}

const kindWord = (
  t: { has: (key: string) => boolean; (key: string): string },
  value: string,
) => (t.has(`kinds.${value}`) ? t(`kinds.${value}`) : value.replace(/_/g, " "));

function Code({ value, label }: { value: unknown; label: string }) {
  return (
    <pre
      dir="ltr"
      tabIndex={0}
      role="region"
      aria-label={label}
      className="max-h-72 overflow-auto rounded-xl bg-ui-highlight p-3 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
    >
      {typeof value === "string" ? value : stringifyPretty(value)}
    </pre>
  );
}

function Save({
  studio,
  saving,
  basePath,
  workflowLabels,
}: {
  studio: Studio;
  saving: boolean;
  basePath: string;
  workflowLabels: Map<string, string>;
}) {
  const t = useTranslations("portal.mapping");
  const { href } = usePortal();
  const { answer, saved, mode, busy } = studio;
  const modes = answer?.save_modes;
  const done = Boolean(saved && saved.ok !== false);
  const off = busy !== null || saving;
  if (done) {
    return (
      <>
        <Card data-testid={`${ID}-saved`}>
          <div role="status" className="flex flex-col gap-3">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <Icon name="check" />
              {t(
                saved?.save_mode === "draft" ||
                  (!saved?.save_mode && mode === "draft")
                  ? "save.drafted"
                  : "save.on",
              )}
            </h2>
            <div className="flex flex-wrap gap-2">
              <ActionLink kind="main" href={href("/integrations/mappings")}>
                {t("backToList")}
              </ActionLink>
            </div>
          </div>
        </Card>
        <Report studio={studio} basePath={basePath} labels={workflowLabels} />
      </>
    );
  }
  const refused = !modes?.direct_allowed && !modes?.draft_allowed;
  return (
    <>
      {saved?.ok === false ? (
        <Notice
          tone="danger"
          role="alert"
          actions={
            <ActionButton size="sm" onClick={() => studio.setStep("check")}>
              {t("save.see")}
            </ActionButton>
          }
        >
          {t("save.refused")}
        </Notice>
      ) : null}
      <Card title={t("steps.save")}>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void studio.save();
          }}
        >
          {refused ? (
            <p>{t("save.notAllowed")}</p>
          ) : (
            <Field label={t("save.how")} htmlFor="mapping-mode">
              <select
                className={fieldClasses}
                value={mode}
                disabled={off}
                onChange={(event) =>
                  studio.setMode(event.target.value as typeof mode)
                }
              >
                {modes?.direct_allowed ? (
                  <option value="direct">{t("save.direct")}</option>
                ) : null}
                {modes?.draft_allowed ? (
                  <option value="draft">{t("save.draft")}</option>
                ) : null}
              </select>
            </Field>
          )}
          {studio.artifact === "integration_plugin" ? (
            <Field label={t("save.name")} htmlFor="mapping-name">
              <input
                className={fieldClasses}
                value={studio.name}
                disabled={busy === "save"}
                onChange={(event) => studio.setName(event.target.value)}
              />
            </Field>
          ) : null}
          <Field
            label={t("save.notes")}
            htmlFor="mapping-notes"
            optional={t("optional")}
          >
            <textarea
              rows={3}
              className={`${fieldClasses} py-2`}
              value={studio.notes}
              disabled={busy === "save"}
              onChange={(event) => studio.setNotes(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
            <ActionButton
              type="submit"
              kind="main"
              busy={busy === "save"}
              disabled={off || refused || studio.blocking > 0}
            >
              {t(mode === "draft" ? "save.draftNow" : "save.onNow")}
            </ActionButton>
            <ActionButton
              disabled={off}
              onClick={() => studio.setStep("check")}
            >
              {t("back")}
            </ActionButton>
          </div>
        </form>
      </Card>
      {saved?.report ? (
        <Report studio={studio} basePath={basePath} labels={workflowLabels} />
      ) : null}
    </>
  );
}

function Report({
  studio,
  basePath,
  labels,
}: {
  studio: Studio;
  basePath: string;
  labels: Map<string, string>;
}) {
  const t = useTranslations("portal.mapping");
  return (
    <Technical label={t("report")}>
      <OperationReportViewer
        report={studio.saved?.report ?? null}
        result={studio.saved?.result ?? null}
        appBasePath={basePath}
        workflowTemplateLabels={labels}
      />
    </Technical>
  );
}
