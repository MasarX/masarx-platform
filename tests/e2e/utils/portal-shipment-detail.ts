import { writeFileSync } from "fs";
import { EvidenceError, type capturePortalFailureScreenshot } from "./evidence";

export const portalShipmentRoute = "/resources/shipments";

const { projects } = require("../../../scripts/ci-hosted/signed-in-journeys.cjs") as {
  projects: { name: string }[];
};

type CheckpointProgress = {
  checkpoint: string;
  completed: string[];
};

export async function runPortalShipmentDetailCheckpoint<T>(
  progress: CheckpointProgress,
  label: string,
  action: () => T | Promise<T>,
): Promise<T> {
  progress.checkpoint = label;
  const result = await action();
  progress.completed.push(label);
  return result;
}

function failureKind(error: unknown) {
  if (error instanceof EvidenceError) return error.code;
  if (error instanceof Error && error.name === "TimeoutError") return "TIMEOUT";
  if (error instanceof Error && "matcherResult" in error) return "ASSERTION_FAILED";
  return "OPERATION_ERROR";
}

function observedCount(value: unknown, maximum = 100) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, maximum)
    : null;
}

export function buildPortalDetailFailureDiagnostics(
  error: unknown,
  observed: Record<string, unknown>,
  variant: string,
  checkoutSha: string | undefined,
) {
  const { lang, dir } = observed;
  const visibility = (key: string) => typeof observed[key] === "boolean" ? observed[key] : null;
  return {
    checkoutSha: checkoutSha && /^[a-f0-9]{40}$/.test(checkoutSha) ? checkoutSha : undefined,
    variant: projects.find(({ name }) => name === variant)?.name ?? "unknown",
    errorKind: failureKind(error),
    observed: {
      urlMatches: observed.urlMatches === true,
      lang: lang === "ar" || lang === "en" ? lang : "unknown",
      dir: dir === "ltr" || dir === "rtl" ? dir : "unknown",
      authRequired: visibility("authRequired"),
      loading: visibility("loading"),
      routeError: visibility("routeError"),
      resourceReady: observed.resourceReady === true,
      resourceBlocked: observed.resourceBlocked === true,
      resourceError: observed.resourceError === true,
      detailVisible: visibility("detailVisible"),
      detailPanels: observedCount(observed.detailPanels),
      primaryIdentifiers: observedCount(observed.primaryIdentifiers),
      ownReferenceMatches: observedCount(observed.ownReferenceMatches, 2),
    },
  };
}

type FailureReceipt = {
  error: unknown;
  observed: Record<string, unknown>;
  variant: string;
  checkoutSha: string | undefined;
  progress: CheckpointProgress;
  capture: Awaited<ReturnType<typeof capturePortalFailureScreenshot>>;
  current: URL;
  target: URL;
  navigationStatus: number | null;
};

export function writePortalDetailFailure(outputPath: string, receipt: FailureReceipt) {
  const { error, observed, variant, checkoutSha, progress, capture, current, target, navigationStatus } = receipt;
  const sameOrigin = current.origin === target.origin;
  const path = ["/", "/signin", portalShipmentRoute].find((known) => sameOrigin && known === current.pathname) ?? "other";
  const errorMessage = error instanceof Error ? error.message : "";
  const diagnostics = buildPortalDetailFailureDiagnostics(error, {
    ...observed, urlMatches: current.href === target.href,
  }, variant, checkoutSha);
  writeFileSync(outputPath, JSON.stringify({
    ...diagnostics,
    completed: progress.completed,
    checkpoint: progress.checkpoint,
    screenshot: capture === "CAPTURED",
    screenshotOutcome: capture,
    navigationStatus,
    navigationInterrupted: /net::ERR_ABORTED|interrupted by another navigation/.test(errorMessage),
    url: { sameOrigin, path },
  }));
}
