import * as fs from "fs";
import * as path from "path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { isTruthy } from "./env";

type MaskFault = "MASK_NOT_VISIBLE" | "MASK_NOT_IN_VIEW" | "MASK_COVERED";
const { findUncoveredMaskFault } = require("./mask-coverage.cjs") as {
  findUncoveredMaskFault: (elements: Element[], fullPage: boolean) => MaskFault | null;
};
type Box = { x: number; y: number; width: number; height: number };
type Viewport = { width: number; height: number };
const { MASK_COLOR, findUnpaintedMask } = require("../../../scripts/ci-hosted/png-mask-samples.cjs") as {
  MASK_COLOR: string;
  findUnpaintedMask: (image: Buffer, viewport: Viewport, boxes: Box[]) => "MASK_NOT_PAINTED" | null;
};
type Layout = Viewport & { x: number; y: number };
const { growToFullLayout, settleLayout } = require("./full-layout.cjs") as {
  growToFullLayout: (options: {
    original: Viewport;
    measure: () => Promise<Layout>;
    resize: (viewport: Viewport) => Promise<void>;
    maxResizes?: number;
  }) => Promise<{ viewport?: Viewport; fault?: "NOT_IN_VIEW" }>;
  settleLayout: () => Promise<void>;
};

const deterministicCss = `
  *,
  *::before,
  *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    scroll-behavior: auto !important;
    caret-color: transparent !important;
  }
`;

// The desktop Console scrolls its content inside a fixed-height shell.
const consoleFullPageStyle = `
  div:has(> div > main > [data-testid="console-app-shell-content"]),
  div:has(> main > [data-testid="console-app-shell-content"]),
  [data-testid="console-app-shell-content"] {
    height: auto !important;
    overflow: visible !important;
  }
`;

function assertContained(parent: string, candidate: string) {
  const relative = path.relative(parent, candidate);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("e2e_evidence_path_outside_root");
  }
  return candidate;
}

function ensureDirectoryWithoutSymlinks(directory: string) {
  let current = path.parse(directory).root;
  const segments = path.relative(current, directory).split(path.sep).filter(Boolean);

  for (const segment of segments) {
    current = path.join(current, segment);
    let stats = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stats) {
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      // Another worker may have created this entry. Validate it in either case.
      stats = fs.lstatSync(current);
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error("e2e_evidence_directory_parent_invalid");
    }
  }
}

async function stabilizePage(page: Page) {
  try {
    await page.addStyleTag({ content: deterministicCss });
  } catch {
    // Ignore style injection failures (e.g., navigation races).
  }
}

export function isCaptureEnabled() {
  return isTruthy(process.env.E2E_CAPTURE_UI);
}

export function resolveEvidenceDir(group: string) {
  const outputRoot = process.env.PLAYWRIGHT_TEST_OUTPUT_DIR?.trim();
  const evidenceRoot = outputRoot
    ? path.resolve(outputRoot, "screenshots")
    : path.join(
        process.cwd(),
        "docs",
        "ops",
        "evidence",
        new Date().toISOString().slice(0, 10),
      );
  return assertContained(evidenceRoot, path.resolve(evidenceRoot, group));
}

export function resolveEvidencePath(group: string, ...segments: string[]) {
  const evidenceDir = resolveEvidenceDir(group);
  const filePath = assertContained(
    evidenceDir,
    path.resolve(evidenceDir, ...segments),
  );
  ensureDirectoryWithoutSymlinks(path.dirname(filePath));
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error("e2e_evidence_output_symlink");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return filePath;
}

export async function captureFullPage(page: Page, filePath: string) {
  await stabilizePage(page);
  await page.screenshot({ path: filePath, fullPage: true });
}

/**
 * Capture specs always run their assertions; only the screenshot write is gated on E2E_CAPTURE_UI.
 * The path resolves lazily so evidence directories are created only when a capture is written.
 */
export async function captureFullPageIfEnabled(
  page: Page,
  evidencePath: (...segments: string[]) => string,
  ...segments: string[]
) {
  if (!isCaptureEnabled()) return;
  await captureFullPage(page, evidencePath(...segments));
}

export async function captureViewport(page: Page, filePath: string) {
  await stabilizePage(page);
  await page.screenshot({ path: filePath });
}

export async function focusWithTab(page: Page, locator: Locator, maxTabs = 60) {
  for (let attempt = 0; attempt < maxTabs; attempt += 1) {
    const isFocused = await locator.evaluate(
      (element) => element === document.activeElement
    );
    if (isFocused) return true;
    await page.keyboard.press("Tab");
  }
  return false;
}

export async function waitForDialogClose(dialog: Locator, trigger: Locator) {
  await expect(dialog).toHaveCount(0);
  // Radix restores focus after detaching the dialog, which can scroll the trigger into view.
  await expect(trigger).toBeFocused();
}

const sweepRoles = new Set(Object.keys(require("../../../config/dev/sweep-roles.json")));
const { origin, ports } = require("../../../scripts/ci-hosted/preview-sweep-fixture.cjs");
const buildSha = /^[a-f0-9]{40}$/;

export function readServedAppSha(app: "console" | "portal") {
  const sha = app === "console" ? process.env.E2E_CONSOLE_SERVED_SHA : process.env.E2E_PORTAL_SERVED_SHA;
  if (sha !== undefined && buildSha.test(sha)) return sha;
  const baseUrl = app === "console" ? process.env.CONSOLE_BASE_URL : process.env.PORTAL_BASE_URL;
  if (sha === undefined && process.env.SWEEP_CONSOLE_JOURNEYS === "1" &&
      baseUrl === origin(ports[app])) return undefined;
  throw new Error("FIXTURE_UNAVAILABLE");
}

const routeKeys = new Map([
  ["/", "dashboard"],
  ["/operations/pickups/waves", "pickup-waves"],
  ["/operations/pickups/requests", "pickup-requests"],
  ["/operations/routes", "dispatch"],
  ["/resources/shipments", "portal-shipments"],
  ["/tracking", "portal-tracking"],
]);
const operatorRouteKeys = new Map([
  ["/commands/shipments.create", "commands-shipments-create"],
  ["/operate/shipments", "operate-shipments"],
  ["/operations/shipment-amend-cancel", "operations-shipment-amend-cancel"],
  ["/resources/shipments/new", "resources-shipments-new"],
]);

type RouteEvidenceOptions = {
  role: string;
  route: string;
  ledgerState?: "rows" | "empty";
  servedSha?: string;
  screenshotName?: string;
};

type ViewportMeasurement = {
  viewportWidth: number;
  viewportHeight: number;
  x: number;
  y: number;
  width: number;
  height: number;
  ratio: number;
};

type EvidenceFailure =
  | "BAD_ARGUMENT"
  | "NOT_IN_VIEW"
  | "MASK_MISSING"
  | MaskFault
  | "MASK_NOT_PAINTED"
  | "THEME_MISMATCH"
  | "NAVIGATION_NOT_READY"
  | "CAPTURE_FAILED";

export class EvidenceError extends Error {
  readonly code: EvidenceFailure;

  constructor(code: EvidenceFailure) {
    super("EVIDENCE_FAILED/" + code);
    this.code = code;
  }
}

export function validateRouteEvidenceOptions(options: unknown): RouteEvidenceOptions {
  if (typeof options !== "object" || options === null) {
    throw new EvidenceError("BAD_ARGUMENT");
  }
  const { role, route, ledgerState, servedSha, screenshotName } = options as Partial<Record<keyof RouteEvidenceOptions, unknown>>;
  const rotation = process.env.SWEEP_CONSOLE_ROTATION === "1";
  const consoleLabelPrint = role === "ops_admin" && route === "/resources/shipments";
  const operatorRoute = rotation && role === "ops_admin" && typeof route === "string"
    ? operatorRouteKeys.get(route) : undefined;
  const routeKey = consoleLabelPrint ? "console-label-print"
    : operatorRoute ?? (typeof route === "string" ? routeKeys.get(route) : undefined);
  if (typeof role !== "string" || (!consoleLabelPrint && !operatorRoute && !sweepRoles.has(role)) || !routeKey ||
      (servedSha !== undefined && (typeof servedSha !== "string" || !buildSha.test(servedSha))) ||
      (screenshotName !== undefined && (!rotation || routeKey.startsWith("portal-") ||
        typeof screenshotName !== "string" || !/^\d+-[a-z0-9-]+-(en|ar)$/.test(screenshotName)))) {
    throw new EvidenceError("BAD_ARGUMENT");
  }
  const args = {
    role,
    route: routeKey,
    ...(servedSha === undefined ? {} : { servedSha }),
    ...(screenshotName === undefined ? {} : { screenshotName }),
  };
  if (routeKey === "pickup-waves" || routeKey === "pickup-requests" || routeKey === "portal-shipments") {
    if (ledgerState !== "rows" && ledgerState !== "empty") {
      throw new EvidenceError("BAD_ARGUMENT");
    }
    return { ...args, ledgerState };
  }
  if ("ledgerState" in options) {
    throw new EvidenceError("BAD_ARGUMENT");
  }
  return args;
}

export function buildRouteEvidenceEntry(
  { role, route, ledgerState, servedSha }: RouteEvidenceOptions,
  variant: string,
) {
  const fileVariant = encodeURIComponent(variant).replaceAll("*", "%2A");
  return {
    role,
    route,
    variant,
    ...(ledgerState === undefined ? {} : { ledgerState }),
    ...(servedSha === undefined ? {} : { servedSha }),
    outcome: "CAPTURED",
    image: [role, route, fileVariant].join("-") + ".png",
  };
}

export function isFullyInView(box: ViewportMeasurement) {
  return (
    box.ratio === 1 &&
    box.width > 0 &&
    box.height > 0 &&
    box.x >= 0 &&
    box.y >= 0 &&
    box.x + box.width <= box.viewportWidth &&
    box.y + box.height <= box.viewportHeight
  );
}

function measureViewport(elements: Element[]) {
  const readMeasurement = (entry?: IntersectionObserverEntry): ViewportMeasurement => {
    const rect = entry?.boundingClientRect;
    return {
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      x: rect?.x ?? 0,
      y: rect?.y ?? 0,
      width: rect?.width ?? 0,
      height: rect?.height ?? 0,
      ratio: entry?.intersectionRatio ?? 0,
    };
  };

  const [element] = elements;
  if (elements.length !== 1 || !element) return readMeasurement();

  element.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
  return new Promise<ViewportMeasurement>((resolve) => {
    // The observer's first sample includes clipping by all scrolling ancestors.
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      resolve(readMeasurement(entry));
    });
    observer.observe(element);
  });
}

const portalIdentifierColumns = '[data-column-key="tracking_number"], [data-column-key="id"], [data-column-key$="_id"]';

export function portalTrackingEvidenceMask(page: Page) {
  return [
    page.locator("[data-evidence-mask]"),
    page.getByTestId("portal-tracking-input"),
    page.getByTestId("portal-tracking-query-readback"),
    page.locator(portalIdentifierColumns),
  ];
}

async function checkRequiredMasks(page: Page, requiredMasks: string[]) {
  const counts = await Promise.all(
    requiredMasks.map((name) => page.locator('[data-evidence-mask="' + name + '"]').count()),
  );
  return counts.includes(0) ? ("MASK_MISSING" as const) : null;
}

async function checkMaskCoverage(mask: Locator[], fullPage: boolean) {
  for (const target of mask) {
    const fault = await target.evaluateAll(findUncoveredMaskFault, fullPage);
    if (fault) return fault;
  }
  return null;
}

type FullLayoutCapture = { viewport: Viewport; maskBoxes: Box[] };

// Grows the viewport until the expanded Console layout stops growing, so the mask checks, the image and the pixel
// samples all see the same layout with every target on screen. Restores the viewport afterwards.
async function captureFullLayout(page: Page, mask: Locator[], imagePath: string): Promise<FullLayoutCapture> {
  const original = page.viewportSize();
  if (!original) throw new EvidenceError("NOT_IN_VIEW");
  const style = await page.addStyleTag({ content: consoleFullPageStyle });
  try {
    // Measure the layout the screenshot will paint: fonts loaded and entry animations finished.
    await page.evaluate(settleLayout);
    const grown = await growToFullLayout({
      original,
      measure: () => page.evaluate(() => {
        window.scrollTo(0, 0);
        const root = document.documentElement;
        return { width: root.scrollWidth, height: root.scrollHeight, x: window.scrollX, y: window.scrollY };
      }),
      resize: async (size) => {
        await page.setViewportSize(size);
        // A resize can start width transitions and resize handlers; let them finish first.
        await page.evaluate(settleLayout);
      },
    });
    if (!grown.viewport) throw new EvidenceError(grown.fault ?? "NOT_IN_VIEW");
    const { viewport } = grown;
    // Full-page mode hit-tests every probe point and fails any point off screen.
    const coverageFault = await checkMaskCoverage(mask, true);
    if (coverageFault) throw new EvidenceError(coverageFault);
    const maskBoxes = (await Promise.all(mask.map((target) => target.evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return { x, y, width, height };
      }))))).flat();
    if (maskBoxes.length === 0) throw new EvidenceError("MASK_MISSING");
    const image = await page.screenshot({
      type: "png",
      fullPage: false,
      animations: "disabled",
      mask,
      maskColor: MASK_COLOR,
      style: "nextjs-portal { display: none }",
    });
    if (findUnpaintedMask(image, viewport, maskBoxes)) throw new EvidenceError("MASK_NOT_PAINTED");
    fs.writeFileSync(imagePath, image);
    return { viewport, maskBoxes };
  } finally {
    await style.evaluate((element) => { element.parentNode?.removeChild(element); }).catch(() => undefined);
    await page.setViewportSize(original).catch(() => undefined);
  }
}

export async function capturePortalFailureScreenshot(
  page: Page,
  filePath: string,
  expectedUrl: string,
  extraMasks: Locator[],
  error: unknown,
) {
  // A failed route capture already reported its reason. Never take a fallback image.
  if (error instanceof EvidenceError) return error.code;

  let navigated = false;
  const markNavigation = () => { navigated = true; };
  const isExpectedDocument = () => !navigated && page.url() === expectedUrl;
  page.on("framenavigated", markNavigation);
  try {
    if (!isExpectedDocument() || await page.getByTestId("portal-app-shell-sidebar").count() !== 1) {
      return "NAVIGATION_NOT_READY";
    }
    const missing = await checkRequiredMasks(page, ["context-identity"]);
    if (missing) return missing;

    const mask = [page.locator("[data-evidence-mask]"), page.locator(portalIdentifierColumns), ...extraMasks];
    const coverageFault = await checkMaskCoverage(mask, false);
    if (!isExpectedDocument()) return "NAVIGATION_NOT_READY";
    if (coverageFault) return coverageFault;

    // Keep the image off disk until navigation can no longer invalidate the mask checks.
    const image = await page.screenshot({
      timeout: 3_000,
      type: "png",
      animations: "disabled",
      mask,
      style: "nextjs-portal { display: none }",
    });
    if (!isExpectedDocument()) return "NAVIGATION_NOT_READY";
    fs.writeFileSync(filePath, image);
    return "CAPTURED";
  } catch {
    return isExpectedDocument() ? "CAPTURE_FAILED" : "NAVIGATION_NOT_READY";
  } finally {
    page.off("framenavigated", markNavigation);
  }
}

export async function captureRouteEvidence(
  page: Page,
  assertedLocator: Locator,
  options: RouteEvidenceOptions,
) {
  let failure: EvidenceFailure = "CAPTURE_FAILED";
  try {
    const args = validateRouteEvidenceOptions(options);
    const info = test.info();
    const { image: defaultImage, ...entry } = buildRouteEvidenceEntry(args, info.project.name);
    const image = args.screenshotName ? args.screenshotName + ".png" : defaultImage;
    let layout: FullLayoutCapture | undefined;
    const app = args.route.startsWith("portal-") ? "portal" : "console";
    const box = await assertedLocator.evaluateAll(measureViewport);
    if (!isFullyInView(box)) {
      console.log([box.viewportWidth, box.viewportHeight, box.x, box.y, box.width, box.height, box.ratio].join(" "));
      const recordPath = info.outputPath(image.replace(/\.png$/, "-not-in-view.json"));
      fs.writeFileSync(recordPath, JSON.stringify({ ...entry, outcome: "NOT_IN_VIEW", box }));
      throw new EvidenceError("NOT_IN_VIEW");
    }

    const requiredMasks = ["context-identity"];
    if (args.route === "dashboard") requiredMasks.push("dashboard-identity");
    if (app === "console" && args.ledgerState === "rows") requiredMasks.push("record-id");
    const missing = await checkRequiredMasks(page, requiredMasks);
    if (missing) throw new EvidenceError(missing);

    failure = "THEME_MISMATCH";
    const theme = info.project.use.colorScheme === "dark" ? "dark" : "light";
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    failure = "NAVIGATION_NOT_READY";
    const sidebar = page.getByTestId(`${app}-app-shell-sidebar`);
    await expect(sidebar.locator(":scope > .opacity-0")).toHaveCount(0);
    const navLink = sidebar.getByTestId("navigation-list").getByRole("link", { includeHidden: true }).first();
    if (await page.getByTestId(`${app}-app-shell-mobile-open`).isVisible()) {
      await expect(navLink).toBeAttached();
    } else {
      await expect(navLink).toBeVisible();
    }

    failure = "CAPTURE_FAILED";
    const imagePath = info.outputPath(image);
    const mask = args.route === "portal-tracking"
      ? portalTrackingEvidenceMask(page)
      : [page.locator("[data-evidence-mask]")];
    if (app === "portal" && args.ledgerState === "rows") mask.push(assertedLocator);
    if (args.screenshotName === undefined) {
      const coverageFault = await checkMaskCoverage(mask, false);
      if (coverageFault) throw new EvidenceError(coverageFault);
      await page.screenshot({
        path: imagePath,
        type: "png",
        fullPage: false,
        animations: "disabled",
        mask,
        style: "nextjs-portal { display: none }",
      });
    } else {
      layout = await captureFullLayout(page, mask, imagePath);
    }
    // Playwright copies an attachment to `attachments/<name>-<sha1 of path>.png`. A fixed name keeps
    // that copy out of the numbered rotation set the nightly admission step counts (#2266).
    await info.attach("route-evidence-image", { path: imagePath, contentType: "image/png" });
    const recordPath = info.outputPath(image.replace(/\.png$/, ".json"));
    fs.writeFileSync(recordPath, JSON.stringify({
      ...entry,
      image,
      routePath: options.route,
      checkoutSha: process.env.GITHUB_SHA,
      runId: process.env.GITHUB_RUN_ID,
      job: process.env.GITHUB_JOB,
      ...(layout && { viewport: layout.viewport, maskBoxes: layout.maskBoxes }),
    }));
    await info.attach("route-evidence-record", {
      path: recordPath,
      contentType: "application/json",
    });
  } catch (error) {
    throw error instanceof EvidenceError ? error : new EvidenceError(failure);
  }
}
