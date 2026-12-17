import { randomUUID } from "node:crypto";
import { writeFileSync } from "fs";
import { deflateSync } from "zlib";
import { expect as browserExpect, test as browserTest, type Locator, type Page, type TestInfo } from "@playwright/test";
import {
  buildRouteEvidenceEntry,
  capturePortalFailureScreenshot,
  captureRouteEvidence,
  EvidenceError,
  isFullyInView,
  readServedAppSha,
  validateRouteEvidenceOptions,
  waitForDialogClose,
} from "../../e2e/utils/evidence";
import { buildPortalDetailFailureDiagnostics, portalShipmentRoute, writePortalDetailFailure } from "../../e2e/utils/portal-shipment-detail";

jest.mock("@playwright/test", () => ({ expect: jest.fn(), test: { info: jest.fn() } }));
jest.mock("fs", () => ({ writeFileSync: jest.fn() }));

const dashboard = { role: "finance_viewer", route: "/" };
const viewport = { viewportWidth: 390, viewportHeight: 844, x: 8, y: 16, width: 374, height: 192, ratio: 1 };
const badArgument = /^EVIDENCE_FAILED\/BAD_ARGUMENT$/;

test.each([
  ["/operations/pickups/waves", "pickup-waves"],
  ["/operations/pickups/requests", "pickup-requests"],
])("requires a ledger state for %s", (route, key) => {
  const pickup = { role: "dispatcher", route };
  for (const ledgerState of ["rows", "empty"]) {
    expect(validateRouteEvidenceOptions({ ...pickup, ledgerState }))
      .toStrictEqual({ role: "dispatcher", route: key, ledgerState });
  }
  expect(() => validateRouteEvidenceOptions(pickup)).toThrow(badArgument);
  expect(() => validateRouteEvidenceOptions({ ...pickup, ledgerState: "loading" })).toThrow(badArgument);
});

test.each([
  ["/", "dashboard"],
  ["/operations/routes", "dispatch"],
])("forbids a ledger state for %s", (route, key) => {
  const options = { role: "dispatcher", route };
  expect(validateRouteEvidenceOptions(options)).toStrictEqual({ role: "dispatcher", route: key });
  for (const ledgerState of ["rows", "empty", undefined]) {
    expect(() => validateRouteEvidenceOptions({ ...options, ledgerState })).toThrow(badArgument);
  }
});

test.each(["console", "portal"] as const)("requires a served SHA outside the %s synthetic fixture", (app) => {
  const { origin, ports } = require("../../../scripts/ci-hosted/preview-sweep-fixture.cjs");
  const baseKey = app === "console" ? "CONSOLE_BASE_URL" : "PORTAL_BASE_URL";
  const shaKey = app === "console" ? "E2E_CONSOLE_SERVED_SHA" : "E2E_PORTAL_SERVED_SHA";
  const env = jest.replaceProperty(process, "env", {
    SWEEP_CONSOLE_JOURNEYS: "1",
    [baseKey]: origin(ports[app]),
  });
  try {
    expect(readServedAppSha(app)).toBeUndefined();
    process.env[shaKey] = "invalid";
    expect(() => readServedAppSha(app)).toThrow("FIXTURE_UNAVAILABLE");
    delete process.env[shaKey];
    process.env[baseKey] = "https://example.invalid";
    expect(() => readServedAppSha(app)).toThrow("FIXTURE_UNAVAILABLE");
    process.env[shaKey] = "a".repeat(40);
    expect(readServedAppSha(app)).toBe("a".repeat(40));
  } finally {
    env.restore();
  }
});

test("accepts the generated operator on the Console shipment route", () => {
  const operator = { role: "ops_admin", route: "/resources/shipments" };
  expect(validateRouteEvidenceOptions(operator)).toStrictEqual({ role: "ops_admin", route: "console-label-print" });
  expect(() => validateRouteEvidenceOptions({ ...operator, route: "/" })).toThrow(badArgument);
});

test("rejects unknown roles and routes", () => {
  expect(() => validateRouteEvidenceOptions({ ...dashboard, role: "unknown" })).toThrow(badArgument);
  expect(() => validateRouteEvidenceOptions({ ...dashboard, route: "/unknown" })).toThrow(badArgument);
});

test("builds an entry with exactly the fields for its route", () => {
  expect(buildRouteEvidenceEntry(validateRouteEvidenceOptions(dashboard), "phone-dark"))
    .toStrictEqual({
      role: "finance_viewer",
      route: "dashboard",
      variant: "phone-dark",
      outcome: "CAPTURED",
      image: "finance_viewer-dashboard-phone-dark.png",
    });
  const pickup = { role: "dispatcher", route: "/operations/pickups/requests", ledgerState: "empty" };
  expect(buildRouteEvidenceEntry(validateRouteEvidenceOptions(pickup), "desktop-light"))
    .toStrictEqual({
      role: "dispatcher",
      route: "pickup-requests",
      variant: "desktop-light",
      ledgerState: "empty",
      outcome: "CAPTURED",
      image: "dispatcher-pickup-requests-desktop-light.png",
    });
});

test("requires focus restoration after the dialog detaches before continuing to capture", async () => {
  const dialog = {} as Locator;
  const trigger = {} as Locator;
  const toHaveCount = jest.fn().mockResolvedValue(undefined);
  const focusFailure = new Error("Focus has not returned to the trigger");
  const toBeFocused = jest.fn(async () => {
    expect(toHaveCount).toHaveBeenCalledWith(0);
    throw focusFailure;
  });
  jest.mocked(browserExpect)
    .mockImplementationOnce((target) => {
      expect(target).toBe(dialog);
      return { toHaveCount } as unknown as ReturnType<typeof browserExpect>;
    })
    .mockImplementationOnce((target) => {
      expect(target).toBe(trigger);
      return { toBeFocused } as unknown as ReturnType<typeof browserExpect>;
    });

  await expect(waitForDialogClose(dialog, trigger)).rejects.toBe(focusFailure);
});

test("requires a nonempty box fully inside the viewport and free of ancestor clipping", () => {
  expect(isFullyInView(viewport)).toBe(true);
  expect(isFullyInView({ ...viewport, ratio: 0.9 })).toBe(false);
  expect(isFullyInView({ ...viewport, y: -1 })).toBe(false);
  expect(isFullyInView({ ...viewport, width: viewport.viewportWidth })).toBe(false);
  expect(isFullyInView({ ...viewport, height: 0 })).toBe(false);
});

test("captures allowlisted Portal shipment evidence and masks its reference", async () => {
  const outputPath = (name: string) => name;
  const attach = jest.fn();
  jest.mocked(browserTest.info).mockReturnValue({
    project: { name: "phone-dark", use: { colorScheme: "dark" } },
    outputPath,
    attach,
  } as unknown as TestInfo);
  jest.mocked(browserExpect).mockReturnValue({
    toHaveAttribute: jest.fn(),
    toHaveCount: jest.fn(),
    toBeAttached: jest.fn(),
  } as unknown as ReturnType<typeof browserExpect>);
  const assertedLocator = { evaluateAll: jest.fn().mockResolvedValueOnce(viewport).mockResolvedValueOnce(null) };
  const sidebar = {
    locator: jest.fn(),
    getByTestId: () => ({ getByRole: () => ({ first: () => ({}) }) }),
  };
  const identityMask = { count: async () => 1 };
  const mask = { evaluateAll: jest.fn().mockResolvedValue(null) };
  const page = {
    locator: jest.fn((selector: string) => selector === "[data-evidence-mask]" ? mask : identityMask),
    getByTestId: jest.fn((id: string) => id === "portal-app-shell-sidebar" ? sidebar : {
      isVisible: async () => true,
    }),
    screenshot: jest.fn(),
  };
  const checkoutSha = "a".repeat(40);
  const env = jest.replaceProperty(process, "env", {
    ...process.env, GITHUB_SHA: checkoutSha, GITHUB_RUN_ID: "123", GITHUB_JOB: "ui",
  });
  const options = {
    role: "sender_user",
    route: "/resources/shipments",
    ledgerState: "rows" as const,
    senderId: randomUUID(),
    trackingReference: randomUUID(),
  };

  try {
    await captureRouteEvidence(page as unknown as Page, assertedLocator as unknown as Locator, options);
  } finally {
    env.restore();
  }

  const image = "sender_user-portal-shipments-phone-dark.png";
  const record = "sender_user-portal-shipments-phone-dark.json";
  expect(page.getByTestId.mock.calls).toStrictEqual([
    ["portal-app-shell-sidebar"], ["portal-app-shell-mobile-open"],
  ]);
  expect(page.locator.mock.calls).toStrictEqual([
    ['[data-evidence-mask="context-identity"]'], ["html"], ["[data-evidence-mask]"],
  ]);
  expect(page.screenshot).toHaveBeenCalledWith(expect.objectContaining({
    path: image, mask: [mask, assertedLocator],
  }));
  expect(attach.mock.calls).toStrictEqual([
    ["route-evidence-image", { path: image, contentType: "image/png" }],
    ["route-evidence-record", { path: record, contentType: "application/json" }],
  ]);
  expect(writeFileSync).toHaveBeenCalledTimes(1);
  const [[recordPath, recordJson]] = jest.mocked(writeFileSync).mock.calls;
  expect(recordPath).toBe(record);
  expect(JSON.parse(String(recordJson))).toStrictEqual({
    role: "sender_user",
    route: "portal-shipments",
    routePath: "/resources/shipments",
    variant: "phone-dark",
    ledgerState: "rows",
    outcome: "CAPTURED",
    image,
    checkoutSha,
    runId: "123",
    job: "ui",
  });
});

test("writes the failed Portal case and measured box in the test output directory", async () => {
  const outputPath = (name: string) => `/evidence/${name}`;
  jest.mocked(browserTest.info).mockReturnValue({
    project: { name: "desktop-dark" },
    outputPath,
  } as unknown as TestInfo);
  jest.mocked(writeFileSync).mockClear();
  const box = { viewportWidth: 1440, viewportHeight: 900, x: 725.25, y: 840.5, width: 268.75, height: 20, ratio: 0.999 };
  const locator = { evaluateAll: jest.fn().mockResolvedValue(box) };
  const page = { screenshot: jest.fn() };

  await expect(captureRouteEvidence(page as unknown as Page, locator as unknown as Locator, {
    role: "sender_user", route: "/resources/shipments", ledgerState: "empty",
  })).rejects.toHaveProperty("message", "EVIDENCE_FAILED/NOT_IN_VIEW");

  expect(page.screenshot).not.toHaveBeenCalled();
  expect(writeFileSync).toHaveBeenCalledTimes(1);
  const [[recordPath, recordJson]] = jest.mocked(writeFileSync).mock.calls;
  expect(recordPath).toBe("/evidence/sender_user-portal-shipments-desktop-dark-not-in-view.json");
  expect(JSON.parse(String(recordJson))).toStrictEqual({
    role: "sender_user",
    route: "portal-shipments",
    ledgerState: "empty",
    variant: "desktop-dark",
    outcome: "NOT_IN_VIEW",
    box,
  });
});

test("fails before taking an image if a required mask is missing", async () => {
  jest.mocked(browserTest.info).mockReturnValue({ project: { name: "phone-dark" } } as TestInfo);
  const evaluateAll = jest.fn().mockResolvedValue(viewport);
  const screenshot = jest.fn();
  const page = {
    screenshot,
    locator: (selector: string) => ({
      count: async () => Number(selector.includes("context-identity")),
    }),
  };
  await expect(captureRouteEvidence(page as unknown as Page, { evaluateAll } as unknown as Locator, dashboard))
    .rejects.toHaveProperty("message", "EVIDENCE_FAILED/MASK_MISSING");
  expect(evaluateAll).toHaveBeenCalledTimes(1);
  expect(screenshot).not.toHaveBeenCalled();
});

function mockRouteCapture() {
  jest.mocked(writeFileSync).mockClear();
  jest.mocked(browserTest.info).mockReturnValue({
    project: { name: "desktop-dark", use: { colorScheme: "dark" } },
    outputPath: (name: string) => name,
    attach: jest.fn(),
  } as unknown as TestInfo);
  jest.mocked(browserExpect).mockImplementation(
    (target) => target as unknown as ReturnType<typeof browserExpect>,
  );

  const toHaveAttribute = jest.fn().mockResolvedValue(undefined);
  const toHaveCount = jest.fn().mockResolvedValue(undefined);
  const toBeAttached = jest.fn().mockResolvedValue(undefined);
  const toBeVisible = jest.fn().mockResolvedValue(undefined);
  const isMobileMenuVisible = jest.fn().mockResolvedValue(false);
  const navigationList = {
    getByRole: (role: string) => role === "link" ? { first: () => ({ toBeAttached, toBeVisible }) } : undefined,
  };
  const sidebar = {
    locator: (selector: string) => selector === ":scope > .opacity-0" ? { toHaveCount } : undefined,
    getByTestId: (id: string) => id === "navigation-list" ? navigationList : undefined,
  };
  const shellLocators = new Map<string, object>([
    ["console-app-shell-sidebar", sidebar],
    ["console-app-shell-mobile-open", { isVisible: isMobileMenuVisible }],
  ]);
  const screenshot = jest.fn();
  const mask = { count: async () => 1, evaluateAll: jest.fn().mockResolvedValue(null) };
  const page = {
    locator: (selector: string) => selector === "html" ? { toHaveAttribute } : mask,
    getByTestId: (id: string) => shellLocators.get(id),
    screenshot,
  };
  const locator = { evaluateAll: jest.fn().mockResolvedValue(viewport) };

  return {
    capture: () => captureRouteEvidence(page as unknown as Page, locator as unknown as Locator, dashboard),
    toHaveAttribute,
    toHaveCount,
    toBeAttached,
    toBeVisible,
    isMobileMenuVisible,
    screenshot,
  };
}

test("blocks image capture when the applied theme differs from the project", async () => {
  const { capture, screenshot, toHaveAttribute } = mockRouteCapture();
  toHaveAttribute.mockRejectedValue(new Error("Expected dark theme, received light. Sample page text."));

  const result = capture();
  await expect(result).rejects.toHaveProperty("message", "EVIDENCE_FAILED/THEME_MISMATCH");
  await expect(result).rejects.not.toHaveProperty("cause");
  expect(toHaveAttribute.mock.calls).toStrictEqual([["data-theme", "dark"]]);
  expect(screenshot).not.toHaveBeenCalled();
  expect(writeFileSync).not.toHaveBeenCalled();
});

test("blocks image capture when navigation is not ready", async () => {
  for (const state of ["sidebar loading", "desktop link hidden", "mobile link missing"] as const) {
    const { capture, screenshot, toHaveCount, toBeVisible, toBeAttached, isMobileMenuVisible } = mockRouteCapture();
    isMobileMenuVisible.mockResolvedValue(state === "mobile link missing");
    const navigationAssertion = {
      "sidebar loading": toHaveCount,
      "desktop link hidden": toBeVisible,
      "mobile link missing": toBeAttached,
    }[state];
    navigationAssertion.mockRejectedValue(new Error(`${state}. Sample page text.`));

    const result = capture();
    await expect(result).rejects.toHaveProperty("message", "EVIDENCE_FAILED/NAVIGATION_NOT_READY");
    await expect(result).rejects.not.toHaveProperty("cause");
    expect(navigationAssertion.mock.calls).toStrictEqual([state === "sidebar loading" ? [0] : []]);
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  }
});

test("drops the runner error and exposes only the fixed failure code", async () => {
  jest.mocked(browserTest.info).mockReturnValue({ project: { name: "phone-dark" } } as TestInfo);
  const syntheticAddress = ["fixture-user", "example.test"].join("@");
  const locator = {
    evaluateAll: jest.fn().mockRejectedValue(new Error("Unexpected value " + syntheticAddress)),
  };
  await expect(captureRouteEvidence({} as Page, locator as unknown as Locator, dashboard))
    .rejects.toHaveProperty("message", "EVIDENCE_FAILED/CAPTURE_FAILED");
});

function mockPortalFailurePage() {
  const expectedUrl = new URL("/resources/shipments", "https://example.test").href;
  const url = jest.fn(() => expectedUrl);
  const shellCount = jest.fn(async () => 1);
  const identityCount = jest.fn(async () => 1);
  const coverage = jest.fn<Promise<string | null>, []>().mockResolvedValue(null);
  const mask = { evaluateAll: coverage };
  const screenshot = jest.fn(async () => Buffer.from("synthetic image"));
  const on = jest.fn();
  const off = jest.fn();
  const page = {
    url, screenshot, on, off,
    getByTestId: () => ({ count: shellCount }),
    locator: (selector: string) => selector === '[data-evidence-mask="context-identity"]'
      ? { count: identityCount }
      : mask,
  } as unknown as Page;
  const capture = (error: unknown = new Error("Fixture assertion failed")) =>
    capturePortalFailureScreenshot(page, "portal-detail-failure.png", expectedUrl, [], error);
  jest.mocked(writeFileSync).mockClear();
  return { capture, url, shellCount, identityCount, coverage, screenshot, on, off, mask };
}

test("writes a failure image after the Portal document and its masks pass", async () => {
  const { capture, screenshot, on, off, mask } = mockPortalFailurePage();
  await expect(capture()).resolves.toBe("CAPTURED");
  expect(screenshot).toHaveBeenCalledWith(expect.objectContaining({ mask: [mask, mask] }));
  expect(writeFileSync).toHaveBeenCalledWith("portal-detail-failure.png", Buffer.from("synthetic image"));
  expect(off).toHaveBeenCalledWith("framenavigated", on.mock.calls[0]![1]);
});

test.each(["MASK_MISSING", "MASK_COVERED"] as const)(
  "keeps structured evidence after a route capture reports %s",
  async (code) => {
    const { capture, screenshot, on } = mockPortalFailurePage();
    const error = new EvidenceError(code);
    await expect(capture(error)).resolves.toBe(code);
    expect(buildPortalDetailFailureDiagnostics(error, {}, "phone-dark", undefined).errorKind).toBe(code);
    expect(on).not.toHaveBeenCalled();
    expect(screenshot).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  },
);

test("keeps structured evidence when the failure page lacks a required or uncovered mask", async () => {
  const { capture, identityCount, coverage, screenshot } = mockPortalFailurePage();
  identityCount.mockResolvedValueOnce(0);
  await expect(capture()).resolves.toBe("MASK_MISSING");
  coverage.mockResolvedValueOnce("MASK_COVERED");
  await expect(capture()).resolves.toBe("MASK_COVERED");
  coverage.mockRejectedValueOnce(new Error("Fixture mask check failed"));
  await expect(capture()).resolves.toBe("CAPTURE_FAILED");
  expect(screenshot).not.toHaveBeenCalled();
  expect(writeFileSync).not.toHaveBeenCalled();
});

test("keeps structured evidence when the failure page has left the Portal document", async () => {
  const { capture, url, shellCount, coverage, screenshot, on } = mockPortalFailurePage();
  url.mockReturnValueOnce("/api/resource-download");
  await expect(capture()).resolves.toBe("NAVIGATION_NOT_READY");
  shellCount.mockResolvedValueOnce(0);
  await expect(capture()).resolves.toBe("NAVIGATION_NOT_READY");
  coverage.mockImplementationOnce(async () => {
    on.mock.calls.at(-1)![1]();
    return null;
  });
  await expect(capture()).resolves.toBe("NAVIGATION_NOT_READY");
  expect(screenshot).not.toHaveBeenCalled();
  expect(writeFileSync).not.toHaveBeenCalled();

  screenshot.mockImplementationOnce(async () => {
    on.mock.calls.at(-1)![1]();
    return Buffer.from("synthetic replacement document");
  });
  await expect(capture()).resolves.toBe("NAVIGATION_NOT_READY");
  expect(writeFileSync).not.toHaveBeenCalled();
});

test("projects Portal detail diagnostics onto known categories", () => {
  const outside = new URL("/" + randomUUID(), "https://example.test").href;
  const diagnostics = buildPortalDetailFailureDiagnostics(new Error(outside), {
    urlMatches: true,
    lang: outside,
    dir: "rtl",
    resourceReady: true,
    resourceBlocked: outside,
    resourceError: false,
    detailPanels: 1,
    primaryIdentifiers: 2,
    ownReferenceMatches: outside,
    extra: outside,
  }, outside, outside);
  expect(diagnostics).toStrictEqual({
    checkoutSha: undefined,
    variant: "unknown",
    errorKind: "OPERATION_ERROR",
    observed: {
      urlMatches: true,
      lang: "unknown",
      dir: "rtl",
      authRequired: null,
      loading: null,
      routeError: null,
      resourceReady: true,
      resourceBlocked: false,
      resourceError: false,
      detailVisible: null,
      detailPanels: 1,
      primaryIdentifiers: 2,
      ownReferenceMatches: null,
    },
  });
  expect(JSON.stringify(diagnostics)).not.toContain(outside);
  const timeout = Object.assign(new Error(outside), { name: "TimeoutError" });
  expect(buildPortalDetailFailureDiagnostics(
    timeout, { lang: "ar", dir: outside }, "desktop-light", "a".repeat(40),
  )).toMatchObject({
    checkoutSha: "a".repeat(40),
    variant: "desktop-light",
    errorKind: "TIMEOUT",
    observed: { lang: "ar", dir: "unknown" },
  });
});

// An 8-bit RGBA PNG, white with one magenta box. The decoder under test does not read chunk CRCs.
function syntheticPng(width: number, height: number, painted: { x: number; y: number; width: number; height: number }) {
  const rows = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 4, 255);
    row[0] = 0;
    for (let x = 0; x < width; x += 1) {
      const inside = x >= painted.x && x < painted.x + painted.width && y >= painted.y && y < painted.y + painted.height;
      if (inside) row[1 + x * 4 + 1] = 0;
    }
    rows.push(row);
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, Buffer.from(type, "latin1"), data, Buffer.alloc(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("captures a rotation route in the expanded layout and admits it only with painted masks", async () => {
  // The mask sits below the original 20 px viewport and is on screen only in the expanded layout.
  const box = { x: 4, y: 22, width: 20, height: 6 };
  const calls: string[] = [];
  const attach = jest.fn();
  jest.mocked(browserTest.info).mockReturnValue({
    project: { name: "desktop-light", use: { colorScheme: "light" } },
    outputPath: (name: string) => name,
    attach,
  } as unknown as TestInfo);
  jest.mocked(browserExpect).mockReturnValue({
    toHaveAttribute: jest.fn(),
    toHaveCount: jest.fn(),
    toBeVisible: jest.fn(),
  } as unknown as ReturnType<typeof browserExpect>);
  jest.mocked(writeFileSync).mockClear();
  const assertedLocator = {
    evaluateAll: jest.fn().mockResolvedValue({ viewportWidth: 40, viewportHeight: 20, x: 1, y: 1, width: 10, height: 5, ratio: 1 }),
  };
  const style = { evaluate: jest.fn(async () => { calls.push("remove-style"); }) };
  const mask = {
    evaluateAll: jest.fn(async (_check: unknown, fullPage?: boolean): Promise<unknown> => {
      if (fullPage === undefined) return [box];
      calls.push("coverage " + fullPage);
      return null;
    }),
  };
  const sidebar = { locator: jest.fn(), getByTestId: () => ({ getByRole: () => ({ first: () => ({}) }) }) };
  const page = {
    locator: jest.fn((selector: string) => selector === "[data-evidence-mask]" ? mask : { count: async () => 1 }),
    getByTestId: jest.fn((id: string) => id === "console-app-shell-sidebar" ? sidebar : { isVisible: async () => false }),
    viewportSize: () => ({ width: 40, height: 20 }),
    addStyleTag: jest.fn(async () => { calls.push("style"); return style; }),
    evaluate: jest.fn(async () => ({ width: 40, height: 30, x: 0, y: 0 })),
    setViewportSize: jest.fn(async ({ width, height }: { width: number; height: number }) => {
      calls.push(`viewport ${width}x${height}`);
    }),
    screenshot: jest.fn(async (_options: object) => { calls.push("screenshot"); return syntheticPng(40, 30, box); }),
  };
  const checkoutSha = "b".repeat(40);
  const env = jest.replaceProperty(process, "env", {
    ...process.env, SWEEP_CONSOLE_ROTATION: "1", GITHUB_SHA: checkoutSha, GITHUB_RUN_ID: "123", GITHUB_JOB: "console-route-screenshots",
  });
  const options = { role: "finance_viewer", route: "/", screenshotName: "1-dashboard-en" };

  try {
    await captureRouteEvidence(page as unknown as Page, assertedLocator as unknown as Locator, options);
    expect(calls).toStrictEqual(["style", "viewport 40x30", "coverage true", "screenshot", "remove-style", "viewport 40x20"]);
    expect(page.screenshot).toHaveBeenCalledWith(expect.objectContaining({ fullPage: false, mask: [mask], maskColor: "#FF00FF" }));
    expect(page.screenshot).not.toHaveBeenCalledWith(expect.objectContaining({ path: expect.anything() }));
    const writes = jest.mocked(writeFileSync).mock.calls;
    expect(writes.map(([path]) => path)).toStrictEqual(["1-dashboard-en.png", "1-dashboard-en.json"]);
    expect(JSON.parse(String(writes[1][1]))).toStrictEqual({
      role: "finance_viewer",
      route: "dashboard",
      routePath: "/",
      variant: "desktop-light",
      outcome: "CAPTURED",
      image: "1-dashboard-en.png",
      checkoutSha,
      runId: "123",
      job: "console-route-screenshots",
      viewport: { width: 40, height: 30 },
      maskBoxes: [box],
    });
    expect(attach.mock.calls.map(([name]) => name)).toStrictEqual(["route-evidence-image", "route-evidence-record"]);

    // The mask moved between the coverage check and the image: nothing is written or attached.
    jest.mocked(writeFileSync).mockClear();
    attach.mockClear();
    page.screenshot.mockResolvedValueOnce(syntheticPng(40, 30, { ...box, y: 2 }));
    await expect(captureRouteEvidence(page as unknown as Page, assertedLocator as unknown as Locator, options))
      .rejects.toHaveProperty("message", "EVIDENCE_FAILED/MASK_NOT_PAINTED");
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    expect(page.setViewportSize).toHaveBeenLastCalledWith({ width: 40, height: 20 });

    // A coverage fault in the expanded layout stops the capture before any image.
    page.screenshot.mockClear();
    mask.evaluateAll.mockImplementationOnce(async () => "MASK_NOT_IN_VIEW");
    await expect(captureRouteEvidence(page as unknown as Page, assertedLocator as unknown as Locator, options))
      .rejects.toHaveProperty("message", "EVIDENCE_FAILED/MASK_NOT_IN_VIEW");
    expect(page.screenshot).not.toHaveBeenCalled();
  } finally {
    env.restore();
  }
});

test("writes only the documented fields for a failed Portal shipment detail checkpoint", () => {
  jest.mocked(writeFileSync).mockClear();
  const reference = randomUUID();
  const text = "Synthetic page text";
  const target = new URL(portalShipmentRoute, "https://portal.example.test");
  target.searchParams.set("id", reference);
  const current = new URL("/somewhere-else", target);
  current.searchParams.set("message", text);

  writePortalDetailFailure("portal-detail-failure.json", {
    progress: { checkpoint: "open", completed: [] },
    capture: "NAVIGATION_NOT_READY",
    checkoutSha: "a".repeat(40),
    variant: "phone-dark",
    navigationStatus: null,
    current,
    target,
    error: new Error(`page.goto: net::ERR_ABORTED at ${target.href}: ${text}`),
    observed: {
      lang: "ar", dir: text, authRequired: false, loading: true, routeError: false,
      resourceReady: false, resourceBlocked: false, resourceError: false, detailVisible: false,
      detailPanels: 0, primaryIdentifiers: 0, ownReferenceMatches: 5, reference, text,
    },
  });

  expect(writeFileSync).toHaveBeenCalledTimes(1);
  const [[path, record]] = jest.mocked(writeFileSync).mock.calls;
  expect(path).toBe("portal-detail-failure.json");
  expect(JSON.parse(String(record))).toStrictEqual({
    checkpoint: "open",
    completed: [],
    checkoutSha: "a".repeat(40),
    variant: "phone-dark",
    errorKind: "OPERATION_ERROR",
    screenshot: false,
    screenshotOutcome: "NAVIGATION_NOT_READY",
    navigationStatus: null,
    navigationInterrupted: true,
    url: { sameOrigin: true, path: "other" },
    observed: {
      urlMatches: false, lang: "ar", dir: "unknown", authRequired: false, loading: true, routeError: false,
      resourceReady: false, resourceBlocked: false, resourceError: false, detailVisible: false,
      detailPanels: 0, primaryIdentifiers: 0, ownReferenceMatches: 2,
    },
  });
  for (const privateValue of [target.href, current.href, reference, text]) {
    expect(record).not.toContain(privateValue);
  }
});
