"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import {
  createUiClient,
  type MappingArtifact,
  type MappingStudioResponse,
  type UiReadResource,
} from "@masarx/api";
import {
  buildResourceSchema,
  buildReviewMappingConfig,
  buildRuntimeMappingConfig,
  collectLeafPaths,
  inferTabularRules,
  normalizeRulesFromMappingConfig,
  parseJsonText,
  stringifyPretty,
  type StudioFieldRule,
  type StudioRequestConfig,
} from "../../../../../../../packages/ui/src/mapping-studio/utils";
import { parseTabularFile } from "../../../../../../../packages/ui/src/tabular-file";

export type SourceType = "json" | "curl" | "openapi" | "csv" | "xlsx";
export type PluginKind = "webhook" | "api";
/** One save at a time, shared by every connection opened on this page. */
export type SaveLock = { take: () => boolean; free: () => void };
export type StudioStep = "source" | "match" | "check" | "save";
export type StudioContext = {
  targetResourceKey?: string | null;
  webhookSourceId?: string | null;
  operationTemplateId?: string | null;
  apiRouteId?: string | null;
  pluginId?: string | null;
  workflowTemplateId?: string | null;
};
type Json = Record<string, unknown>;
type Busy = "file" | "read" | "check" | "save" | null;

export const ARTIFACTS: MappingArtifact[] = [
  "tabular_import",
  "webhook_inbound",
  "api_outbound",
  "integration_plugin",
];
const firstSource = (artifact: MappingArtifact): SourceType =>
  artifact === "tabular_import"
    ? "csv"
    : artifact === "webhook_inbound"
      ? "json"
      : "curl";
const kindOf = (artifact: MappingArtifact): PluginKind =>
  artifact === "webhook_inbound" ? "webhook" : "api";
export const sendsOut = (artifact: MappingArtifact, kind: PluginKind) =>
  artifact === "api_outbound" ||
  (artifact === "integration_plugin" && kind === "api");

const record = (value: unknown): Json | null =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : null;
const readJson = <T>(text: string, fallback: T): T | null => {
  try {
    return parseJsonText<T>(text, fallback);
  } catch {
    return null;
  }
};

/** What the server's parser needs for each kind of source. */
export function parseRequest({
  artifact,
  kind,
  type,
  text,
  request,
}: {
  artifact: MappingArtifact;
  kind: PluginKind;
  type: SourceType;
  text: string;
  request: StudioRequestConfig;
}): Json {
  if (type === "curl")
    return {
      artifact,
      source_type: "curl",
      source_payload: { raw: text },
      plugin_kind: kind,
    };
  if (type === "openapi")
    return {
      artifact,
      source_type: "openapi",
      source_payload: { openapi: parseJsonText(text, {}) },
      plugin_kind: kind,
    };
  if (kind === "webhook")
    return {
      artifact,
      source_type: "webhook_sample",
      source_payload: { sample: parseJsonText(text, {}) },
      plugin_kind: "webhook",
    };
  return {
    artifact,
    source_type: "manual",
    plugin_kind: "api",
    inbound_config: {
      route: {
        method: request.method || "POST",
        path_template: "/",
        body_sample: parseJsonText(text, {}),
      },
    },
  };
}

/** The first value at a path such as `$.order.items[*].sku`. */
export function valueAt(sample: unknown, path: string): string {
  let value = sample;
  for (const part of path
    .replace(/^\$\.?/, "")
    .split(/\.|(?=\[\*\])/)
    .filter(Boolean)) {
    value =
      part === "[*]"
        ? Array.isArray(value)
          ? value[0]
          : undefined
        : record(value)?.[part];
  }
  return value === null || value === undefined || typeof value === "object"
    ? ""
    : String(value);
}

export const columnOf = (path: string) =>
  path.startsWith("column:") ? path.slice("column:".length) : null;

/** Everything the mapping studio does, without its looks. A change to the source or the rules drops an old check. */
export function useStudio({
  artifact: firstArtifact,
  context,
  lock,
}: {
  artifact: MappingArtifact;
  context: StudioContext;
  lock: SaveLock;
}) {
  const ui = React.useMemo(() => createUiClient(), []);
  const [step, setStep] = React.useState<StudioStep>("source");
  const [artifact, setArtifactState] = React.useState(firstArtifact);
  const [kind, setKindState] = React.useState<PluginKind>(
    kindOf(firstArtifact),
  );
  const [type, setTypeState] = React.useState<SourceType>(
    firstSource(firstArtifact),
  );
  const [text, setTextState] = React.useState("");
  const [columns, setColumns] = React.useState<string[]>([]);
  const [rows, setRows] = React.useState<Json[]>([]);
  const [target, setTargetState] = React.useState(
    context.targetResourceKey ?? "",
  );
  const [ownSchema, setOwnSchema] = React.useState<string | null>(null);
  const [rules, setRules] = React.useState<StudioFieldRule[]>([]);
  const [suggested, setSuggested] = React.useState<Json | null>(null);
  const [contract, setContract] = React.useState<Json | null>(null);
  const [requestText, setRequestTextState] = React.useState("{}");
  const [workflowText, setWorkflowTextState] = React.useState(
    context.workflowTemplateId
      ? stringifyPretty({
          mode: "attach_existing",
          workflow_template_id: context.workflowTemplateId,
        })
      : "{}",
  );
  const [name, setNameState] = React.useState("");
  const [notes, setNotesState] = React.useState("");
  const [answer, setAnswer] = React.useState<MappingStudioResponse | null>(
    null,
  );
  const [saved, setSaved] = React.useState<MappingStudioResponse | null>(null);
  const [mode, setModeState] = React.useState<"direct" | "draft">("direct");
  const [testEnabled, setTestEnabled] = React.useState<boolean | undefined>(
    undefined,
  );
  const [testRevision, setTestRevision] = React.useState(0);
  const [busy, setBusy] = React.useState<Busy>(null);
  const [error, setError] = React.useState<unknown>(null);
  const turn = React.useRef(0);
  const savingHere = React.useRef(false);

  const registry = useQuery({
    queryKey: ["portal-mapping-registry"],
    queryFn: () => ui.readRegistry(),
  });
  const resources = React.useMemo(
    () =>
      (registry.data?.resources ?? []).filter(
        (entry): entry is UiReadResource => Boolean(entry?.key),
      ),
    [registry.data],
  );
  const resource = resources.find((entry) => entry.key === target) ?? null;
  // The target's own fields, until the person writes their own list.
  const schemaText =
    ownSchema ??
    (resource ? stringifyPretty(buildResourceSchema(resource)) : "{}");
  const schema = React.useMemo(
    () => readJson<Json>(schemaText, {}),
    [schemaText],
  );

  const body = React.useMemo(() => {
    const route = record(contract?.route);
    if (route) return route.body_sample ?? {};
    const webhook = record(contract?.webhook);
    if (webhook) return webhook.sample_payload ?? {};
    return type === "json" ? readJson<unknown>(text, {}) : null;
  }, [contract, text, type]);
  const paths = React.useMemo(
    () =>
      artifact === "tabular_import"
        ? columns.map((column) => `column:${column}`)
        : body === null
          ? []
          : collectLeafPaths(body),
    [artifact, body, columns],
  );
  const example = (path: string) => {
    const column = columnOf(path);
    return column === null
      ? valueAt(body, path)
      : (rows.map((row) => String(row[column] ?? "").trim()).find(Boolean) ??
          "");
  };
  const runtime = React.useMemo(
    () =>
      buildRuntimeMappingConfig(
        artifact,
        rules,
        artifact === "tabular_import" ? { target_resource_key: target } : null,
        suggested,
      ),
    [artifact, rules, suggested, target],
  );

  /** The answer of a request made before this change no longer counts. */
  const stop = () => {
    turn.current += 1;
    setBusy(null);
    setError(null);
  };
  const dropCheck = () => {
    stop();
    setAnswer(null);
    setSaved(null);
  };
  const dropSource = () => {
    dropCheck();
    setSuggested(null);
    setRules([]);
    setContract(null);
  };
  const dropSave = () => {
    if (savingHere.current) stop();
    setSaved(null);
  };

  const setArtifact = (next: MappingArtifact) => {
    dropSource();
    setArtifactState(next);
    setTypeState(firstSource(next));
    setKindState(kindOf(next));
    setTextState("");
    setColumns([]);
    setRows([]);
    setTestEnabled(undefined);
  };
  const setType = (next: SourceType) => {
    dropSource();
    setTypeState(next);
  };
  const setKind = (next: PluginKind) => {
    dropSource();
    setKindState(next);
  };
  const setText = (next: string) => {
    dropSource();
    setTextState(next);
  };
  const setRequestText = (next: string) => {
    dropSource();
    setRequestTextState(next);
  };
  const setTarget = (next: string) => {
    dropCheck();
    setTargetState(next);
  };
  const setSchemaText = (next: string) => {
    dropCheck();
    setOwnSchema(next);
  };
  const setWorkflowText = (next: string) => {
    dropCheck();
    setWorkflowTextState(next);
  };
  const setName = (next: string) => {
    dropSave();
    setNameState(next);
  };
  const setNotes = (next: string) => {
    dropSave();
    setNotesState(next);
  };
  const setMode = (next: "direct" | "draft") => {
    dropSave();
    setModeState(next);
  };
  /** Told by the test panel; the same answer twice must not cancel a save. */
  const testEnabledNow = React.useRef<boolean | undefined>(undefined);
  const setTesting = React.useCallback((enabled: boolean | undefined) => {
    if (testEnabledNow.current === enabled) return;
    testEnabledNow.current = enabled;
    if (savingHere.current) {
      turn.current += 1;
      setBusy(null);
    }
    setSaved(null);
    setTestEnabled(enabled);
  }, []);

  const addRule = (path = "", field = "") => {
    dropCheck();
    setRules((current) => [
      ...current,
      {
        target_field: field,
        source_path: path,
        source_column: columnOf(path),
        source: "manual",
        confidence: 1,
      },
    ]);
  };
  const setRule = (
    index: number,
    patch: { target?: string; path?: string },
  ) => {
    dropCheck();
    setRules((current) =>
      current.map((rule, at) =>
        at === index
          ? {
              ...rule,
              ...(patch.target === undefined
                ? {}
                : { target_field: patch.target, confidence: 1 }),
              ...(patch.path === undefined
                ? {}
                : {
                    source_path: patch.path,
                    source_column: columnOf(patch.path),
                  }),
            }
          : rule,
      ),
    );
  };
  const removeRule = (index: number) => {
    dropCheck();
    setRules((current) => current.filter((_, at) => at !== index));
  };

  /** Runs one request; an answer that is no longer wanted is ignored. */
  const run = async (
    during: Exclude<Busy, null>,
    work: (current: () => boolean) => Promise<void>,
  ) => {
    const mine = ++turn.current;
    const current = () => mine === turn.current;
    setBusy(during);
    setError(null);
    try {
      await work(current);
    } catch (caught) {
      if (current()) setError(caught);
    } finally {
      if (current()) setBusy(null);
    }
  };

  const openFile = (file: File) => {
    dropSource();
    return run("file", async (current) => {
      const parsed = await parseTabularFile(file);
      if (!current()) return;
      setTypeState(parsed.format === "csv" ? "csv" : "xlsx");
      setColumns(parsed.headers);
      setRows(parsed.rows.slice(0, 20));
      setTextState(file.name);
      setRules(
        inferTabularRules(parsed.headers, parseJsonText<Json>(schemaText, {})),
      );
    });
  };

  /** Reads the source and suggests which field each value fills. */
  const readSource = () =>
    run("read", async (current) => {
      if (artifact === "tabular_import") {
        setRules(
          inferTabularRules(columns, parseJsonText<Json>(schemaText, {})),
        );
        setStep("match");
        return;
      }
      const request = readJson<StudioRequestConfig>(requestText, {}) ?? {};
      const parsed = await ui.mappingStudio.parse(
        parseRequest({ artifact, kind, type, text, request }),
      );
      if (!current()) return;
      const inferred =
        sendsOut(artifact, kind) && parsed.normalized_contract
          ? await ui.mappingStudio.infer({
              artifact,
              normalized_contract: parsed.normalized_contract,
            })
          : parsed;
      if (!current()) return;
      const suggestion = record(inferred.mapping_suggestion) ?? {};
      const next = normalizeRulesFromMappingConfig(suggestion);
      setAnswer(null);
      setSaved(null);
      setContract(record(parsed.normalized_contract));
      setSuggested(suggestion);
      setRules(next);
      const outbound = Array.isArray(inferred.outbound_suggestions)
        ? record(inferred.outbound_suggestions[0])
        : null;
      if (outbound) setRequestTextState(stringifyPretty(outbound));
      setStep("match");
    });

  const shared = () => ({
    artifact,
    normalized_contract: contract,
    target_schema: parseJsonText<Json>(schemaText, {}),
    request_config: parseJsonText<Json>(requestText, {}),
    workflow_binding: parseJsonText<Json>(workflowText, {}),
    source_payload:
      artifact === "tabular_import"
        ? { columns, sample_rows: rows }
        : undefined,
  });

  const check = () =>
    run("check", async (current) => {
      const response = await ui.mappingStudio.preview({
        ...shared(),
        mapping_config:
          artifact === "tabular_import"
            ? buildReviewMappingConfig(artifact, rules, {
                target_resource_key: target,
              })
            : runtime,
      });
      if (!current()) return;
      setAnswer(response);
      setSaved(null);
      const modes = response.save_modes;
      if (modes?.recommended) setModeState(modes.recommended);
      else if (modes && !modes.direct_allowed && modes.draft_allowed)
        setModeState("draft");
      setStep("check");
    });

  const blocking = answer?.review?.review_summary?.blocking_count ?? 0;

  /** Saves once at a time, also while the page moves on to another connection. */
  const save = async () => {
    if (!answer?.review || blocking > 0 || !lock.take()) return;
    savingHere.current = true;
    try {
      await run("save", async (current) => {
        const response = await ui.mappingStudio.save({
          ...shared(),
          save_mode: mode,
          ...(artifact === "webhook_inbound" &&
          context.webhookSourceId &&
          testEnabled !== undefined
            ? { test_enabled: testEnabled }
            : {}),
          plugin_name: name || undefined,
          plugin_id: context.pluginId ?? undefined,
          webhook_source_id: context.webhookSourceId ?? undefined,
          operation_template_id: context.operationTemplateId ?? undefined,
          api_route_id: context.apiRouteId ?? undefined,
          notes: notes || undefined,
          target_resource_key: target || undefined,
          mapping_config: runtime,
        });
        if (!current()) return;
        setSaved(response);
        if (response.ok === false) {
          // The refusal carries its own check; show those problems.
          setAnswer({
            ...response,
            save_modes: response.save_modes ?? answer.save_modes,
          });
          return;
        }
        if (response.ok === true && response.save_mode === "direct")
          setTestRevision((value) => value + 1);
      });
    } finally {
      savingHere.current = false;
      lock.free();
    }
  };

  return {
    step,
    setStep,
    artifact,
    setArtifact,
    kind,
    setKind,
    type,
    setType,
    text,
    setText,
    columns,
    rows,
    target,
    setTarget,
    resource,
    resources,
    registry,
    schemaText,
    schema,
    setSchemaText,
    requestText,
    setRequestText,
    workflowText,
    setWorkflowText,
    contract,
    rules,
    addRule,
    setRule,
    removeRule,
    paths,
    example,
    runtime,
    name,
    setName,
    notes,
    setNotes,
    mode,
    setMode,
    answer,
    blocking,
    saved,
    testRevision,
    setTesting,
    busy,
    error,
    openFile,
    readSource,
    check,
    save,
  };
}

export type Studio = ReturnType<typeof useStudio>;
