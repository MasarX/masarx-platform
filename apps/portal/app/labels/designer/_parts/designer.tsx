"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn, ConfirmDialog, ErrorBoundary } from "@masarx/ui/client";
import {
  placeAddedBlock,
  fitBlockToPage,
} from "../../../../../../packages/ui/src/label-designer/canvas/block-geometry";
import type { TemplateBlock } from "../../../../../../packages/ui/src/label-designer/canvas/canvas-types";
import {
  useAssets,
  useBootstrap,
  useDraftActions,
  usePreview,
  useRunWithBusyState,
  useScopeData,
  useShipmentBoxes,
} from "../../../../../../packages/ui/src/label-designer/use-label-designer-data";
import { useLabelDesignerStore } from "../../../../../../packages/ui/src/label-designer/use-label-designer-store";
import { useUndoRedo } from "../../../../../../packages/ui/src/label-designer/use-undo-redo";
import {
  asText,
  firstParam,
  formatJson,
  isDraftStatus,
  parseScopeKey,
} from "../../../../../../packages/ui/src/label-designer/utils";
import { useUnsavedChangesGuard } from "../../../../../../packages/ui/src/use-unsaved-changes";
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
  Technical,
} from "../../../_kit";
import { useFormat, usePortal } from "../../../_kit/client";
import {
  isUnsaved,
  readFields,
  readLayout,
  readProblems,
  readsAsDesign,
  writeBlocks,
  type Problem,
} from "./designer-model";
import { DesignList, Images, TryIt } from "./designer-panels";

const LabelCanvas = React.lazy(() =>
  import("../../../../../../packages/ui/src/label-designer/canvas/label-canvas").then(
    (module) => ({ default: module.LabelCanvas }),
  ),
);
const BlockCatalog = React.lazy(() =>
  import("../../../../../../packages/ui/src/label-designer/block-catalog-sidebar").then(
    (module) => ({ default: module.BlockCatalogSidebar }),
  ),
);
const Layers = React.lazy(() =>
  import("../../../../../../packages/ui/src/label-designer/canvas/canvas-layers-panel").then(
    (module) => ({ default: module.CanvasLayersPanel }),
  ),
);
const BlockSettings = React.lazy(() =>
  import("../../../../../../packages/ui/src/label-designer/block-property-panel").then(
    (module) => ({ default: module.BlockPropertyPanel }),
  ),
);

export type DesignerProps = {
  searchParams?: Record<string, string | string[] | undefined>;
  testIdPrefix: string;
};

const PANELS = ["designs", "block", "try", "images"] as const;
type Panel = (typeof PANELS)[number];
type Ask =
  | { kind: "publish" }
  | { kind: "leave"; go: () => void }
  | { kind: "deleteImage"; path: string; name: string };

export function Designer({
  searchParams,
  testIdPrefix: prefix,
}: DesignerProps) {
  const t = useTranslations("portal.designer");
  const format = useFormat();
  const { scopeType: ownType, scopeId: ownId } = usePortal();
  const [state, dispatch] = useLabelDesignerStore();
  const scoped = ownType === "client" || ownType === "sender";
  const requestedScope = parseScopeKey(
    firstParam(searchParams?.scope_type) && firstParam(searchParams?.scope_id)
      ? `${firstParam(searchParams?.scope_type)}:${firstParam(searchParams?.scope_id)}`
      : scoped && ownId
        ? `${ownType}:${ownId}`
        : null,
  );
  const draftRef = React.useRef(
    asText(firstParam(searchParams?.draft_id)) || null,
  );
  const shipmentRef = React.useRef(
    asText(firstParam(searchParams?.shipment_id)) || null,
  );
  const boxRef = React.useRef(
    asText(firstParam(searchParams?.shipment_box_id)) || null,
  );

  const canRead =
    state.capabilities.includes("*") ||
    state.capabilities.includes("label_design.read");
  const canWrite =
    state.capabilities.includes("*") ||
    state.capabilities.includes("label_design.write");
  const busy = Boolean(state.busyAction);
  const locked = !canWrite || busy || state.scopeLoading;
  // The whole organization's design belongs to its own team; a client or sender works on their own.
  const scopes = React.useMemo(
    () =>
      state.scopeOptions.filter(
        (option) => !scoped || option.scopeType !== "tenant",
      ),
    [state.scopeOptions, scoped],
  );
  const scope =
    scopes.find((option) => option.key === state.selectedScopeKey) ??
    scopes[0] ??
    null;
  const draft =
    state.drafts.find((entry) => entry.id === state.selectedDraftId) ?? null;
  const editing = Boolean(draft && isDraftStatus(draft.status));

  const bootstrap = useBootstrap(dispatch, requestedScope, shipmentRef);
  const loadScope = useScopeData(state, dispatch, scope, draftRef);
  const {
    load: loadAssets,
    upload,
    openAsset,
    deleteAsset,
  } = useAssets(state, dispatch);
  const loadBoxes = useShipmentBoxes(dispatch);
  const { loadSamplePayload, previewDraft } = usePreview(state, dispatch);
  const { createDraft, saveDraft, publishDraft } = useDraftActions(
    state,
    dispatch,
    scope,
    loadScope,
  );
  const runBusy = useRunWithBusyState(dispatch);

  const [panel, setPanel] = React.useState<Panel>("designs");
  const [code, setCode] = React.useState(false);
  const [block, setBlock] = React.useState<number | null>(null);
  const [ask, setAsk] = React.useState<Ask | null>(null);
  const [nameMissing, setNameMissing] = React.useState(false);
  const [done, setDone] = React.useState<string | null>(null);
  const [problems, setProblems] = React.useState<Problem[] | null>(null);
  const [failed, setFailed] = React.useState("load");
  const nameRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    void bootstrap();
  }, [bootstrap]);
  React.useEffect(() => {
    if (scope && state.organizationId && canRead) void loadScope();
  }, [canRead, loadScope, scope, state.organizationId]);
  React.useEffect(() => {
    if (state.selectedShipmentId)
      void loadBoxes(state.selectedShipmentId, boxRef);
    else
      dispatch({
        type: "SET_SHIPMENT_BOXES",
        payload: { shipmentBoxes: [], selectedShipmentBoxId: "" },
      });
  }, [dispatch, loadBoxes, state.selectedShipmentId]);
  React.useEffect(() => {
    if (canRead && state.organizationId) void loadAssets();
  }, [canRead, loadAssets, state.organizationId]);

  const { blocks, page } = React.useMemo(
    () => readLayout(state.draftEditor, state.labelType),
    [state.draftEditor, state.labelType],
  );
  const fields = React.useMemo(
    () => readFields(state.fieldCatalogJson),
    [state.fieldCatalogJson],
  );
  const goodCode = readsAsDesign(state.draftEditor);
  const loaded = !state.bootLoading && !state.scopeLoading && Boolean(scope);
  const unsaved =
    loaded &&
    canWrite &&
    isUnsaved(draft, state.effectiveDesignJson, {
      name: state.draftName,
      labelType: state.labelType,
      design: state.draftEditor,
    });
  const setDesign = React.useCallback(
    (design: string) => {
      setDone(null);
      dispatch({ type: "SET_DRAFT_EDITOR", payload: design });
    },
    [dispatch, setDone],
  );
  const { undo, redo, canUndo, canRedo } = useUndoRedo(
    state.draftEditor,
    setDesign,
    !locked,
    `${scope?.key}:${state.selectedDraftId}`,
  );
  const setBlocks = (next: TemplateBlock[]) => {
    if (!locked)
      setDesign(writeBlocks(state.draftEditor, state.labelType, next));
  };
  const addBlock = (next: TemplateBlock) => {
    if (!locked) {
      setBlocks([...blocks, placeAddedBlock(next, blocks, page)]);
      setBlock(blocks.length);
      setPanel("block");
    }
  };

  useUnsavedChangesGuard({
    enabled: true,
    isSubmitting: false,
    hasChanges: unsaved,
    warningMessage: t("leave.text"),
  });

  const run = React.useCallback(
    async (action: string, work: () => Promise<void>) => {
      setFailed(action);
      setDone(null);
      setProblems(null);
      await runBusy(action, async () => {
        await work();
        setDone(action);
      });
    },
    [runBusy, setDone, setFailed, setProblems],
  );

  /** Reads back what is wrong, so a refused design never ends in "something failed". */
  const findProblems = React.useCallback(async (draftId: string) => {
    const response = await createUiClient().rpc<{
      ok?: boolean;
      errors?: unknown;
      error?: unknown;
    }>("label_designer_validate_label_design_draft", { p_draft_id: draftId });
    const list = readProblems(response?.errors);
    if (response?.ok !== true && list.length === 0)
      throw new Error("label_design_check_failed");
    return list;
  }, []);
  const check = () =>
    run("check", async () => {
      const list = await findProblems(state.selectedDraftId);
      if (list.length > 0) {
        setProblems(list);
        throw new Error("label_design_has_problems");
      }
    });
  const save = React.useCallback(
    () => run("save", saveDraft),
    [run, saveDraft],
  );
  const publish = () =>
    run("publish", async () => {
      try {
        await publishDraft();
      } catch (error) {
        const list = await findProblems(state.selectedDraftId).catch(() => []);
        if (list.length) setProblems(list);
        throw error;
      }
    });
  const create = () => {
    if (!state.draftName.trim()) {
      setNameMissing(true);
      setPanel("designs");
      nameRef.current?.focus();
      return;
    }
    void run("create", createDraft);
  };
  const leaving = (go: () => void) =>
    unsaved ? setAsk({ kind: "leave", go }) : go();
  const choose = (id: string) =>
    leaving(() => {
      const next = state.drafts.find((entry) => entry.id === id) ?? null;
      setBlock(null);
      setDone(null);
      setProblems(null);
      dispatch({
        type: "SELECT_DRAFT",
        payload: next
          ? {
              selectedDraftId: next.id,
              draftName: next.draft_name ?? "",
              labelType: next.label_type,
              draftEditor: formatJson(next.draft_value),
            }
          : {
              selectedDraftId: "",
              draftName: "",
              labelType: state.labelType,
              draftEditor: state.effectiveDesignJson,
            },
      });
    });

  React.useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!event.metaKey && !event.ctrlKey) return;
      const key = event.key.toLowerCase();
      if (key === "s") {
        event.preventDefault();
        if (!locked && editing && goodCode) void save();
      } else if (key === "p") {
        event.preventDefault();
        if (!busy && state.selectedDraftId && state.selectedShipmentId)
          void run("preview", previewDraft);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    busy,
    editing,
    goodCode,
    locked,
    previewDraft,
    run,
    save,
    state.selectedDraftId,
    state.selectedShipmentId,
  ]);

  if (state.bootLoading)
    return (
      <Screen>
        <PageHead title={t("title")} />
        <Card>
          <p
            role="status"
            className="py-20 text-center text-ui-muted"
            data-testid={`${prefix}-loading`}
          >
            {t("loading")}
          </p>
        </Card>
      </Screen>
    );
  if (state.bootError) {
    return (
      <Screen>
        <PageHead title={t("title")} />
        <Notice
          tone="danger"
          role="alert"
          data-testid={`${prefix}-boot-error`}
          actions={
            <ActionButton
              size="sm"
              icon="refresh"
              onClick={() => void bootstrap()}
            >
              {t("retry")}
            </ActionButton>
          }
        >
          {t("failed.open")}
        </Notice>
      </Screen>
    );
  }
  if (!canRead || !scope) {
    return (
      <Screen data-testid={`${prefix}-denied`}>
        <PageHead title={t("title")} />
        <Notice icon="key" data-testid={`${prefix}-capability-error`}>
          <p className="font-medium">{t("denied")}</p>
          <p>{t("deniedNext")}</p>
        </Notice>
      </Screen>
    );
  }

  const typeName = (value: string) =>
    t.has(`types.${value}`)
      ? t(`types.${value}`)
      : (state.labelTypeOptions.find((option) => option.value === value)
          ?.label ?? value);
  const types = [
    ...new Set([
      ...state.labelTypeOptions.map((option) => option.value),
      ...state.drafts.map((entry) => entry.label_type),
      state.labelType,
    ]),
  ].filter(Boolean);
  const scopeName = (option: (typeof scopes)[number]) =>
    option.scopeType === "tenant" ? t("everyone") : option.label;
  const status = !draft
    ? { label: t("status.inUse"), tone: "neutral" as const }
    : editing
      ? { label: t("status.draft"), tone: "info" as const }
      : {
          label: t.has(`status.${draft.status}`)
            ? t(`status.${draft.status}`)
            : draft.status,
          tone: "success" as const,
        };
  const problemText = ({ code, message, items }: Problem) => {
    const what = t.has(`faults.${code}`) ? t(`faults.${code}`) : message;
    return items.length > 0
      ? t("faultOn", { items: items.join(t("and")), what })
      : what;
  };
  const width = (page.width_inch ?? 4) * 25.4;
  const height = (page.height_inch ?? 6) * 25.4;

  return (
    <Screen data-testid={`${prefix}-ready`}>
      <PageHead
        title={t("title")}
        status={
          <span role="status" className="flex flex-wrap items-center gap-2">
            <Chip tone={status.tone}>{status.label}</Chip>
            {!canWrite ? (
              <Chip>{t("viewOnly")}</Chip>
            ) : unsaved ? (
              <Chip tone="warning">{t("unsaved")}</Chip>
            ) : null}
          </span>
        }
        actions={
          canWrite ? (
            <>
              {draft ? (
                <ActionButton
                  busy={state.busyAction === "check"}
                  disabled={busy || unsaved}
                  title={unsaved ? t("checkSaved") : undefined}
                  onClick={() => void check()}
                  data-testid={`${prefix}-validate-draft`}
                >
                  {t("check")}
                </ActionButton>
              ) : null}
              {editing ? (
                <>
                  <ActionButton
                    icon="save"
                    busy={state.busyAction === "save"}
                    disabled={locked || !unsaved || !goodCode}
                    onClick={() => void save()}
                    data-testid={`${prefix}-save-draft`}
                  >
                    {t("save")}
                  </ActionButton>
                  <ActionButton
                    kind="main"
                    busy={state.busyAction === "publish"}
                    disabled={locked || !goodCode}
                    onClick={() => setAsk({ kind: "publish" })}
                    data-testid={`${prefix}-publish-draft`}
                  >
                    {t("publish")}
                  </ActionButton>
                </>
              ) : (
                <ActionButton
                  kind="main"
                  icon="plus"
                  busy={state.busyAction === "create"}
                  disabled={locked || !goodCode}
                  onClick={create}
                  data-testid={`${prefix}-create-draft`}
                >
                  {draft ? t("copy") : t("new")}
                </ActionButton>
              )}
            </>
          ) : null
        }
      />

      {state.pageError ? (
        <Notice
          tone="danger"
          role="alert"
          data-testid={`${prefix}-error`}
          actions={
            failed === "load" ? (
              <ActionButton
                size="sm"
                icon="refresh"
                onClick={() => void loadScope()}
              >
                {t("retry")}
              </ActionButton>
            ) : null
          }
        >
          <p className="font-medium">
            {problems
              ? t("problems", { count: problems.length })
              : t(`failed.${failed}`)}
          </p>
          {problems ? (
            <ul className="mt-1 list-disc ps-5 text-[13px]">
              {problems.map((problem) => (
                <li key={JSON.stringify(problem)}>{problemText(problem)}</li>
              ))}
            </ul>
          ) : null}
        </Notice>
      ) : done && t.has(`done.${done}`) ? (
        <Notice tone="success" icon="check" role="status">
          {t(`done.${done}`)}
        </Notice>
      ) : null}

      <Card
        flush
        className="overflow-hidden"
        aria-busy={state.scopeLoading || busy}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-ui-border bg-ui-highlight/40 p-3">
          <select
            aria-label={t("design")}
            value={state.selectedDraftId}
            disabled={busy}
            onChange={(event) => choose(event.target.value)}
            className={cn(
              fieldClasses,
              "w-auto min-w-0 max-w-[240px] md:min-h-[36px]",
            )}
            data-testid={`${prefix}-draft-select`}
          >
            <option value="">{t("inUseNow")}</option>
            {state.drafts.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.draft_name || typeName(entry.label_type)}
              </option>
            ))}
          </select>
          <select
            aria-label={t("type")}
            value={state.labelType}
            disabled={busy || (Boolean(draft) && !editing)}
            onChange={(event) =>
              dispatch({ type: "SET_LABEL_TYPE", payload: event.target.value })
            }
            className={cn(fieldClasses, "w-auto max-w-[190px] md:min-h-[36px]")}
            data-testid={`${prefix}-label-type`}
          >
            {types.map((value) => (
              <option key={value} value={value}>
                {typeName(value)}
              </option>
            ))}
          </select>
          <select
            aria-label={t("appliesTo")}
            value={scope.key}
            disabled={busy}
            onChange={(event) => {
              const key = event.target.value;
              leaving(() => {
                setBlock(null);
                setDone(null);
                setFailed("load");
                dispatch({ type: "SET_SELECTED_SCOPE_KEY", payload: key });
              });
            }}
            className={cn(fieldClasses, "w-auto max-w-[220px] md:min-h-[36px]")}
            data-testid={`${prefix}-scope-select`}
          >
            {scopes.map((option) => (
              <option key={option.key} value={option.key}>
                {scopeName(option)}
              </option>
            ))}
          </select>
          <span className="font-mono text-xs text-ui-muted">
            <bdi>
              {t("size", {
                width: format.number(Math.round(width)),
                height: format.number(Math.round(height)),
              })}
            </bdi>
          </span>
          <ActionButton
            kind="quiet"
            size="sm"
            className="ms-auto"
            aria-pressed={code}
            onClick={() => setCode(!code)}
            data-testid={`${prefix}-tab-code`}
          >
            {code ? t("visual") : t("code")}
          </ActionButton>
        </div>
        {state.scopesRefused ? (
          <p className="border-b border-ui-border px-4 py-2 text-[13px] text-ui-muted">
            {t("scopesRefused")}
          </p>
        ) : null}

        {state.scopeLoading ? (
          <p role="status" className="py-24 text-center text-ui-muted">
            {t("loading")}
          </p>
        ) : (
          <div className="grid lg:grid-cols-[190px_minmax(0,1fr)] xl:grid-cols-[200px_minmax(0,1fr)_300px]">
            <aside
              aria-label={t("add")}
              className="flex flex-col gap-4 overflow-y-auto border-ui-border p-3 max-lg:border-b lg:max-h-[72vh] lg:border-e"
            >
              <React.Suspense fallback={null}>
                <BlockCatalog
                  formatNumber={format.number}
                  fieldCatalog={fields}
                  assets={state.assets}
                  testIdPrefix={`${prefix}-catalog`}
                  readOnly={locked || !goodCode}
                  onAddBlock={addBlock}
                />
                {blocks.length > 0 ? (
                  <Layers
                    blocks={blocks}
                    selectedIndices={block === null ? [] : [block]}
                    readOnly={locked}
                    onSelect={(index) => {
                      setBlock(index);
                      setPanel("block");
                    }}
                    onBlocksChange={setBlocks}
                  />
                ) : null}
              </React.Suspense>
            </aside>
            <div className="min-w-0 p-3">
              {code ? (
                <Field
                  label={t("codeLabel")}
                  htmlFor={`${prefix}-draft-json`}
                  error={
                    goodCode ? undefined : (
                      <span data-testid={`${prefix}-draft-json-error`}>
                        {t("badCode")}
                      </span>
                    )
                  }
                >
                  <textarea
                    value={state.draftEditor}
                    dir="ltr"
                    rows={24}
                    spellCheck={false}
                    readOnly={locked}
                    onChange={(event) => setDesign(event.target.value)}
                    className={`${fieldClasses} py-2 font-mono text-xs`}
                    data-testid={`${prefix}-draft-json`}
                  />
                </Field>
              ) : !goodCode ? (
                <Blank
                  action={
                    <ActionButton onClick={() => setCode(true)}>
                      {t("code")}
                    </ActionButton>
                  }
                >
                  {t("badCode")}
                </Blank>
              ) : (
                <ErrorBoundary
                  fallback={
                    <Blank
                      action={
                        <ActionButton onClick={() => setCode(true)}>
                          {t("code")}
                        </ActionButton>
                      }
                    >
                      {t("failed.editor")}
                    </Blank>
                  }
                >
                  <React.Suspense
                    fallback={
                      <p
                        role="status"
                        className="py-24 text-center text-ui-muted"
                      >
                        {t("loading")}
                      </p>
                    }
                  >
                    {/* A label is measured from its left edge in every language. */}
                    <div dir="ltr" className="overflow-x-auto">
                      <LabelCanvas
                        formatNumber={format.number}
                        blocks={blocks}
                        page={page}
                        readOnly={locked}
                        testIdPrefix={`${prefix}-canvas`}
                        onBlocksChange={setBlocks}
                        onSelectBlock={(index) => {
                          setBlock(index);
                          if (index !== null) setPanel("block");
                        }}
                        selectedBlockIndex={block}
                        canUndo={canUndo}
                        canRedo={canRedo}
                        onUndo={undo}
                        onRedo={redo}
                      />
                    </div>
                  </React.Suspense>
                </ErrorBoundary>
              )}
            </div>
            <aside
              aria-label={t(`panels.${panel}`)}
              className="min-w-0 overflow-y-auto border-ui-border max-xl:border-t lg:max-xl:col-span-2 xl:max-h-[72vh] xl:border-s"
            >
              <div
                role="tablist"
                aria-label={t("panels.label")}
                className="sticky top-0 z-[1] flex border-b border-ui-border bg-ui-surface"
              >
                {PANELS.map((entry, index) => (
                  <button
                    key={entry}
                    type="button"
                    role="tab"
                    id={`${prefix}-tab-${entry}`}
                    aria-selected={panel === entry}
                    aria-controls={`${prefix}-panel`}
                    tabIndex={panel === entry ? 0 : -1}
                    onClick={() => setPanel(entry)}
                    onKeyDown={(event) => {
                      if (
                        event.key !== "ArrowRight" &&
                        event.key !== "ArrowLeft"
                      )
                        return;
                      const forward =
                        (event.key === "ArrowRight") !==
                        (getComputedStyle(event.currentTarget).direction ===
                          "rtl");
                      const next =
                        PANELS[
                          (index + (forward ? 1 : PANELS.length - 1)) %
                            PANELS.length
                        ]!;
                      setPanel(next);
                      document.getElementById(`${prefix}-tab-${next}`)?.focus();
                    }}
                    className={cn(
                      "min-h-[44px] flex-1 border-b-2 px-1 text-[13px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent",
                      panel === entry
                        ? "border-ui-accent text-ui-ink"
                        : "border-transparent text-ui-muted hover:text-ui-ink",
                    )}
                  >
                    {t(`panels.${entry}`)}
                  </button>
                ))}
              </div>
              <div
                id={`${prefix}-panel`}
                role="tabpanel"
                aria-labelledby={`${prefix}-tab-${panel}`}
                className="flex flex-col gap-4 p-4"
              >
                {panel === "designs" ? (
                  <>
                    {canWrite && (!draft || editing) ? (
                      <Field
                        label={t("name")}
                        htmlFor={`${prefix}-draft-name`}
                        error={
                          nameMissing && !state.draftName.trim()
                            ? t("nameMissing")
                            : undefined
                        }
                        hint={draft ? undefined : t("nameHint")}
                      >
                        <input
                          ref={nameRef}
                          value={state.draftName}
                          disabled={locked}
                          onChange={(event) => {
                            setNameMissing(false);
                            dispatch({
                              type: "SET_DRAFT_NAME",
                              payload: event.target.value,
                            });
                          }}
                          className={fieldClasses}
                          data-testid={`${prefix}-draft-name`}
                        />
                      </Field>
                    ) : null}
                    <DesignList
                      drafts={state.drafts}
                      selected={state.selectedDraftId}
                      disabled={busy}
                      typeName={typeName}
                      onChoose={choose}
                      testId={`${prefix}-designs`}
                    />
                  </>
                ) : panel === "block" ? (
                  block !== null && blocks[block] ? (
                    <React.Suspense fallback={null}>
                      <BlockSettings
                        block={blocks[block]}
                        blockIndex={block}
                        dpi={page.dpi}
                        testIdPrefix={`${prefix}-block-props`}
                        readOnly={locked}
                        onUpdate={(index, updates) =>
                          setBlocks(
                            blocks.map((entry, at) =>
                              at === index
                                ? fitBlockToPage(
                                    { ...entry, ...updates },
                                    page,
                                    entry,
                                  )
                                : entry,
                            ),
                          )
                        }
                      />
                    </React.Suspense>
                  ) : (
                    <p className="text-ui-muted">{t("pickBlock")}</p>
                  )
                ) : panel === "try" ? (
                  <TryIt
                    state={state}
                    prefix={prefix}
                    unsaved={unsaved}
                    onShipment={(id) =>
                      dispatch({
                        type: "SET_SELECTED_SHIPMENT_ID",
                        payload: id,
                      })
                    }
                    onBox={(id) =>
                      dispatch({
                        type: "SET_SELECTED_SHIPMENT_BOX_ID",
                        payload: id,
                      })
                    }
                    onPreview={() => void run("preview", previewDraft)}
                    onSample={() => void run("sample", loadSamplePayload)}
                  />
                ) : (
                  <Images
                    state={state}
                    prefix={prefix}
                    canWrite={canWrite}
                    onRetry={() => void loadAssets()}
                    onUpload={(files) =>
                      void run("upload", async () => {
                        for (const file of files) await upload(file);
                      })
                    }
                    onOpen={(path) => void run("image", () => openAsset(path))}
                    onDelete={(path, name) =>
                      setAsk({ kind: "deleteImage", path, name })
                    }
                  />
                )}
              </div>
            </aside>
          </div>
        )}
      </Card>

      <Technical label={t("technical")}>
        <div className="grid gap-4 py-2 lg:grid-cols-2">
          {(
            [
              ["effective-design", "design", state.effectiveDesignJson],
              [
                "effective-print-profile",
                "printer",
                state.effectivePrintProfileJson,
              ],
              [
                "effective-render-policy",
                "rules",
                state.effectiveRenderPolicyJson,
              ],
              ["field-catalog", "fields", state.fieldCatalogJson],
              ["media-catalog", "media", state.mediaCatalogJson],
            ] as const
          ).map(([id, name, value]) => (
            <div key={id} className="min-w-0">
              <h2 className="mb-1 font-medium">{t(`inForce.${name}`)}</h2>
              <pre
                dir="ltr"
                tabIndex={0}
                role="region"
                aria-label={t(`inForce.${name}`)}
                className="max-h-56 overflow-auto rounded-lg border border-ui-border bg-ui-highlight/40 p-3 text-start text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent"
                data-testid={`${prefix}-${id}`}
              >
                {value}
              </pre>
            </div>
          ))}
        </div>
      </Technical>

      <ConfirmDialog
        open={ask !== null}
        onOpenChange={(open) => {
          if (!open) setAsk(null);
        }}
        onConfirm={() => {
          if (ask?.kind === "publish") void publish();
          else if (ask?.kind === "leave") ask.go();
          else if (ask) void run("deleteImage", () => deleteAsset(ask.path));
        }}
        title={
          ask?.kind === "publish"
            ? t("confirmPublish.title")
            : ask?.kind === "leave"
              ? t("leave.title")
              : t("confirmDelete.title", {
                  name: ask?.kind === "deleteImage" ? ask.name : "",
                })
        }
        description={
          ask?.kind === "publish"
            ? t("confirmPublish.text", {
                scope: scopeName(scope),
                type: typeName(state.labelType),
              })
            : ask?.kind === "leave"
              ? t("leave.text")
              : t("confirmDelete.text")
        }
        confirmLabel={
          ask?.kind === "publish"
            ? t("publish")
            : ask?.kind === "leave"
              ? t("leave.yes")
              : t("delete")
        }
        cancelLabel={t("cancel")}
        tone={ask?.kind === "publish" ? "default" : "danger"}
        testIdPrefix={`${prefix}-confirm`}
      />
    </Screen>
  );
}
