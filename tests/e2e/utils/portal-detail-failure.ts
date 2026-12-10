import { writeFileSync } from "fs";

export const portalShipmentRoute = "/resources/shipments";

type FailureInput = {
  checkpoint: string;
  navigationStatus: number | null;
  current: URL;
  target: URL;
  error: unknown;
  observed: Record<string, unknown>;
};

export function writePortalDetailFailure(outputPath: string, input: FailureInput) {
  const { checkpoint, navigationStatus, current, target, error, observed } = input;
  const sameOrigin = current.origin === target.origin;
  const path = ["/", "/signin", portalShipmentRoute].find((known) => sameOrigin && known === current.pathname) ?? "other";
  const errorMessage = error instanceof Error ? error.message : "";
  const navigationInterrupted = /net::ERR_ABORTED|interrupted by another navigation/.test(errorMessage);
  const { lang, dir, ownReferenceMatches } = observed;
  const visible = (key: string) => typeof observed[key] === "boolean" ? observed[key] : null;

  writeFileSync(outputPath, JSON.stringify({
    checkpoint,
    navigationStatus,
    navigationInterrupted,
    url: { sameOrigin, path, matchesTarget: current.href === target.href },
    observed: {
      lang: lang === null || lang === "ar" || lang === "en" ? lang : "other",
      dir: dir === null || dir === "rtl" || dir === "ltr" || dir === "auto" ? dir : "other",
      authRequired: visible("authRequired"),
      loading: visible("loading"),
      routeError: visible("routeError"),
      resourceReady: visible("resourceReady"),
      resourceBlocked: visible("resourceBlocked"),
      resourceError: visible("resourceError"),
      detailVisible: visible("detailVisible"),
      ownReferenceMatches: typeof ownReferenceMatches === "number" && Number.isSafeInteger(ownReferenceMatches) &&
        ownReferenceMatches >= 0 ? Math.min(ownReferenceMatches, 2) : null,
    },
  }));
}
