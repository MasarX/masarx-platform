import { expect, type Frame, type Locator, type Page, type Response } from "@playwright/test";
import * as en from "../../../packages/config/messages/en.json";
import * as ar from "../../../packages/config/messages/ar.json";

const progressMessages = [en.ui.resourceActions.printProgress, ar.ui.resourceActions.printProgress];
const messagePattern = (values: string[]) => new RegExp(`(?:${values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`);
const hideName = messagePattern(progressMessages.map((messages) => messages.actions.hide));
const dismissName = messagePattern(progressMessages.map((messages) => messages.dismiss));

export const SHIPMENTS_PRINT_ACTION_KEY = "shipments.print_labels";

export type PrintActionResult = {
  workflowRunId: string;
  requestPayload: Record<string, unknown> | null;
  selectionIds: string[];
  fallbackObserved: boolean;
  progressObserved: boolean;
  downloadObserved: boolean;
  evidencePage: Page;
};

export type PrintProgressWidgetSurfaceState =
  | "expanded-active"
  | "expanded-terminal"
  | "minimized"
  | "missing";

function normalizeSelectionIds(payload: Record<string, unknown> | null) {
  if (!payload) return [] as string[];
  const rawIds = payload.p_selection_ids;
  if (Array.isArray(rawIds)) {
    return rawIds
      .map((value) => (typeof value === "string" ? value.trim() : ""))
      .filter(Boolean);
  }
  if (typeof rawIds === "string") {
    return rawIds
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
  }
  const rawId = payload.p_selection_id;
  if (typeof rawId === "string" && rawId.trim()) return [rawId.trim()];
  return [] as string[];
}

function parseSelectionCount(payload: Record<string, unknown> | null, fallback: number) {
  if (!payload) return fallback;
  const raw = payload.p_selection_count;
  const parsed =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.floor(parsed));
}

function parseRpcRequestPayload(response: Response) {
  const request = response.request();
  const parseRecord = (value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  try {
    const parsed = request.postDataJSON();
    const asRecord = parseRecord(parsed);
    if (asRecord) return asRecord;
  } catch {
    // Fallback to raw postData parse below.
  }
  try {
    const raw = request.postData() ?? "";
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parseRecord(parsed);
  } catch {
    return null;
  }
}

export function isRetriablePrintProgressControlError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /detached from the DOM|element is not attached|Target page, context or browser has been closed/i.test(
    message
  );
}

export async function waitForPrintProgressWidgetSurfaceState(params: {
  page?: unknown;
  progressWidget: Pick<Locator, "isVisible" | "getByRole">;
  minimizedWidget: Pick<Locator, "isVisible">;
  timeoutMs?: number;
  pollIntervalMs?: number;
}): Promise<PrintProgressWidgetSurfaceState> {
  const {
    progressWidget,
    minimizedWidget,
    timeoutMs = 10_000,
    pollIntervalMs = 250,
  } = params;

  const detectSurfaceState = async (): Promise<PrintProgressWidgetSurfaceState | null> => {
    if (await minimizedWidget.isVisible().catch(() => false)) {
      return "minimized";
    }
    if (await progressWidget.isVisible().catch(() => false)) {
      if (
        await progressWidget
          .getByRole("button", { name: hideName })
          .isVisible()
          .catch(() => false)
      ) {
        return "expanded-active";
      }
      if (
        await progressWidget
          .getByRole("button", { name: dismissName })
          .isVisible()
          .catch(() => false)
      ) {
        return "expanded-terminal";
      }
    }
    return null;
  };

  let observedState: PrintProgressWidgetSurfaceState | null = null;
  try {
    await expect
      .poll(
        async () => {
          observedState = await detectSurfaceState();
          return observedState;
        },
        {
          timeout: timeoutMs,
          intervals: [Math.max(1, pollIntervalMs)],
        }
      )
      .not.toBeNull();
  } catch {
    // Fall through to final state check below.
  }

  if (observedState) {
    return observedState;
  }
  if (await minimizedWidget.isVisible().catch(() => false)) {
    return "minimized";
  }
  if (await progressWidget.isVisible().catch(() => false)) {
    return "expanded-terminal";
  }
  return "missing";
}

export async function clickPrintProgressControl(params: {
  page?: unknown;
  control: Pick<Locator, "click">;
  timeoutMs?: number;
  pollIntervalMs?: number;
  successProbe?: () => Promise<boolean>;
}) {
  const {
    control,
    timeoutMs = 20_000,
    pollIntervalMs = 250,
    successProbe,
  } = params;
  const deadline = Date.now() + timeoutMs;
  let succeeded = false;
  let lastError: unknown = null;
  let fatalError: unknown = null;

  try {
    await expect
      .poll(
        async () => {
          try {
            await control.click({ timeout: Math.max(1_000, Math.min(5_000, deadline - Date.now())) });
            succeeded = true;
            return true;
          } catch (error) {
            lastError = error;
            const recovered = successProbe ? await successProbe().catch(() => false) : false;
            if (recovered) {
              succeeded = true;
              return true;
            }
            if (!isRetriablePrintProgressControlError(error)) {
              fatalError = error;
              return true;
            }
            return false;
          }
        },
        {
          timeout: timeoutMs,
          intervals: [Math.max(1, pollIntervalMs)],
        }
      )
      .toBe(true);
  } catch {
    // Fall through to recovery/error handling below.
  }

  if (fatalError) {
    throw fatalError;
  }
  if (succeeded) {
    return;
  }
  if (successProbe && (await successProbe().catch(() => false))) {
    return;
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Timed out while interacting with the print progress control.");
}

export async function runPrintLabelsAction(params: {
  page: Page;
  actionButton: Locator;
  bulkActionsTestIdPrefix: string;
  expectedSelectionCount: number;
  expectedTitles: readonly [string, string];
  expectedSelectionId?: string | null;
  contextLabel: string;
  actionKey?: string;
}) {
  const {
    page,
    actionButton,
    bulkActionsTestIdPrefix,
    expectedSelectionCount,
    expectedTitles,
    expectedSelectionId,
    contextLabel,
    actionKey = SHIPMENTS_PRINT_ACTION_KEY,
  } = params;

  await actionButton.click({ timeout: 20_000 });
  const confirmDialog = page.locator(
    `[data-testid="${bulkActionsTestIdPrefix}-confirm-dialog"]`
  );
  await expect(confirmDialog).toBeVisible();

  const eventTimeoutMs = 25_000;
  const rpcResponsePromise = page.waitForResponse(
    async (response) => {
      if (!response.url().includes("/rpc/ui_execute_command_v1")) return false;
      if (response.request().method() !== "POST") return false;
      const postData = response.request().postData() ?? "";
      return postData.includes(actionKey);
    },
    { timeout: 60_000 }
  );
  const maybeNewPagePromise = page.context()
    .waitForEvent("page", { timeout: eventTimeoutMs })
    .catch(() => null);
  const downloadObservedPromise = page
    .waitForEvent("download", { timeout: eventTimeoutMs })
    .then(() => true)
    .catch(() => false);

  const [rpcResponse] = await Promise.all([
    rpcResponsePromise,
    page
      .locator(`[data-testid="${bulkActionsTestIdPrefix}-confirm-submit"]`)
      .click({ timeout: 20_000 }),
  ]);
  const requestPayload = parseRpcRequestPayload(rpcResponse);
  if (!requestPayload || requestPayload.p_action_key !== actionKey) {
    throw new Error(`Invalid print command request payload for ${contextLabel}.`);
  }
  const selectionIds = normalizeSelectionIds(requestPayload);
  const selectionCount = parseSelectionCount(requestPayload, selectionIds.length);
  expect(selectionCount).toBe(expectedSelectionCount);
  if (selectionIds.length < expectedSelectionCount) {
    throw new Error(`Missing selection IDs in print request payload for ${contextLabel}.`);
  }
  if (expectedSelectionId && !selectionIds.includes(expectedSelectionId)) {
    throw new Error(
      `Expected selection id ${expectedSelectionId} missing from print payload for ${contextLabel}.`
    );
  }

  const rpcPayload = await rpcResponse.json().catch(() => null);
  const workflowRunId =
    rpcPayload && typeof rpcPayload.workflow_run_id === "string"
      ? rpcPayload.workflow_run_id.trim()
      : "";
  if (!workflowRunId) {
    throw new Error(`Missing workflow_run_id in print command response for ${contextLabel}.`);
  }

  const progressWidget = page.locator(
    `[data-testid="${bulkActionsTestIdPrefix}-print-progress"]`
  );
  await expect(progressWidget).toBeVisible({ timeout: 60_000 });
  await expect(progressWidget).toContainText(
    messagePattern([...expectedTitles])
  );
  const activityReference = messagePattern(progressMessages.map((messages) => messages.diagnostics.runId.replace("{workflowRunId}", workflowRunId)));
  await expect(progressWidget).not.toContainText(activityReference);

  const technicalDetailsButton = progressWidget.getByRole("button", {
    name: messagePattern(progressMessages.map((messages) => messages.actions.technicalDetails)),
  });
  await expect(technicalDetailsButton).toBeVisible();
  await expect(technicalDetailsButton).toHaveAttribute("aria-expanded", "false");
  await technicalDetailsButton.click({ timeout: 20_000 });
  await expect(technicalDetailsButton).toHaveAttribute("aria-expanded", "true");
  const details = page.getByTestId(`${bulkActionsTestIdPrefix}-print-progress-details`);
  await expect(details).toBeVisible();
  await expect(details).toContainText(activityReference);

  const hideButton = progressWidget.getByRole("button", { name: hideName });
  const minimizedWidget = page.locator(
    `[data-testid="${bulkActionsTestIdPrefix}-print-progress-minimized"]`
  );
  let progressSurfaceLost = false;
  const initialSurfaceState = await waitForPrintProgressWidgetSurfaceState({
    page,
    progressWidget,
    minimizedWidget,
    timeoutMs: 20_000,
  });

  if (initialSurfaceState === "expanded-active") {
    await clickPrintProgressControl({
      page,
      control: hideButton,
      successProbe: async () =>
        (await minimizedWidget.isVisible().catch(() => false)) ||
        !(await progressWidget.isVisible().catch(() => false)) ||
        (await progressWidget
          .getByRole("button", { name: dismissName })
          .isVisible()
          .catch(() => false)),
    });
  }

  const postHideSurfaceState = await waitForPrintProgressWidgetSurfaceState({
    page,
    progressWidget,
    minimizedWidget,
    timeoutMs: 20_000,
  });
  const fallbackPath = `/workflows/runs/${workflowRunId}#outputs`;
  let fallbackObserved = false;
  let progressObserved = false;
  let downloadObserved = false;
  let evidencePage = page;
  if (postHideSurfaceState === "minimized") {
    progressObserved = true;
  } else if (postHideSurfaceState === "missing") {
    progressSurfaceLost = true;
  }
  const observeFallback = (frame: Frame) => {
    if (frame === page.mainFrame() && frame.url().includes(fallbackPath)) {
      fallbackObserved = true;
    }
  };
  page.on("framenavigated", observeFallback);
  try {
    const firstEvent = await new Promise<
      { kind: "page"; page: Page } | { kind: "download" } | null
    >((resolve) => {
      let settled = false;
      let pending = 2;
      const finish = (
        value: { kind: "page"; page: Page } | { kind: "download" } | null
      ) => {
        if (settled) return;
        if (value) {
          settled = true;
          resolve(value);
          return;
        }
        pending -= 1;
        if (pending === 0) {
          settled = true;
          resolve(null);
        }
      };

      void maybeNewPagePromise.then((nextPage) =>
        finish(nextPage ? { kind: "page", page: nextPage } : null)
      );
      void downloadObservedPromise.then((observed) =>
        finish(observed ? { kind: "download" } : null)
      );
    });
    const maybeNewPage = firstEvent?.kind === "page" ? firstEvent.page : null;
    if (firstEvent?.kind === "download") {
      downloadObserved = true;
    }
    if (await progressWidget.isVisible().catch(() => false)) {
      progressObserved = true;
    }
    if (maybeNewPage) {
      await maybeNewPage
        .waitForLoadState("domcontentloaded", { timeout: 60_000 })
        .catch(() => null);
      const targetUrl = maybeNewPage.url();
      if (targetUrl.includes(`/workflows/runs/${workflowRunId}`) && targetUrl.includes("#outputs")) {
        throw new Error(`Unexpected print fallback redirect observed for ${contextLabel}.`);
      }
      if (/^(https?:\/\/|about:blank)/i.test(targetUrl)) {
        downloadObserved = true;
        evidencePage = page;
        await maybeNewPage.close().catch(() => null);
      }
    }
    if (fallbackObserved) {
      throw new Error(`Unexpected print fallback redirect observed for ${contextLabel}.`);
    }
    expect(page.url()).not.toContain(fallbackPath);
  } finally {
    page.off("framenavigated", observeFallback);
  }
  if (progressSurfaceLost && !(progressObserved || downloadObserved)) {
    throw new Error(`Print progress widget disappeared before completion evidence for ${contextLabel}.`);
  }
  expect(progressObserved || downloadObserved).toBeTruthy();

  return {
    workflowRunId,
    requestPayload,
    selectionIds,
    fallbackObserved,
    progressObserved,
    downloadObserved,
    evidencePage,
  } satisfies PrintActionResult;
}
