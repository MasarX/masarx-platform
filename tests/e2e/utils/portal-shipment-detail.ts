import { EvidenceError } from "./evidence";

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

function observedCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, 100)
    : null;
}

export function buildPortalDetailFailureDiagnostics(
  error: unknown,
  observed: Record<string, unknown>,
  variant: string,
  checkoutSha: string | undefined,
) {
  const { lang, dir } = observed;
  return {
    checkoutSha: checkoutSha && /^[a-f0-9]{40}$/.test(checkoutSha) ? checkoutSha : undefined,
    variant: projects.find(({ name }) => name === variant)?.name ?? "unknown",
    errorKind: failureKind(error),
    observed: {
      urlMatches: observed.urlMatches === true,
      lang: lang === "ar" || lang === "en" ? lang : "unknown",
      dir: dir === "ltr" || dir === "rtl" ? dir : "unknown",
      resourceReady: observed.resourceReady === true,
      resourceBlocked: observed.resourceBlocked === true,
      resourceError: observed.resourceError === true,
      detailPanels: observedCount(observed.detailPanels),
      primaryIdentifiers: observedCount(observed.primaryIdentifiers),
      ownReferenceMatches: observedCount(observed.ownReferenceMatches),
    },
  };
}
