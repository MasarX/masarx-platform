// One-off visual diff harness — captures the design demo
// (`FieldOps V2.html` with showCanvas=true on the design server) and
// our implementation gallery, both at the same viewport, then writes
// per-screen PNGs into __screenshots__/visual-diff/ for side-by-side
// review. Runs under `design-capture.config.ts`, whose preflight checks
// that both servers are up.

import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

import { designUrl, outDir as OUT_DIR } from "./servers.js";

const DESIGN_URL = `${designUrl}/canvas.html`; // canvas-mode copy with showCanvas=true
const DESIGN_LIVE_URL = `${designUrl}/FieldOps%20V2.html`; // single working prototype frame
const IMPL_GALLERY_URL = "/?v2=preview&gallery=1";

test.use({
  viewport: { width: 2400, height: 1400 },
  deviceScaleFactor: 1,
});

// Force every Geist / Geist Mono weight to fully load before capture.
// `document.fonts.ready` alone is insufficient: with `font-display: swap`
// a face stays "unloaded" until a glyph triggers it, so `.ready` can
// resolve while text is still painted in the system fallback. Explicitly
// `document.fonts.load(...)` each weight, await it, then await `.ready` —
// this guarantees both the design canvas and the impl gallery screenshot
// the real Geist render, not a fallback (the dominant cross-renderer
// pixel-diff drift source when the impl silently fell back).
async function waitForFonts(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if (typeof document === "undefined" || !document.fonts) return;
    const families = ["Geist", "Geist Mono"];
    const weights = ["400", "500", "600", "700"];
    try {
      await Promise.all(
        families.flatMap((family) =>
          weights.map((weight) => document.fonts.load(`${weight} 16px "${family}"`)),
        ),
      );
    } catch {
      /* a missing weight must not block the capture */
    }
    if (document.fonts.ready) await document.fonts.ready;
  });
  // One rAF so the swap repaint lands before the screenshot.
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
}

async function shot(page: Page, name: string): Promise<void> {
  await waitForFonts(page);
  await page.screenshot({ path: path.join(OUT_DIR, `${name}.png`), fullPage: true });
}

// Capture the impl phone frame by its exact element bounding box. The
// gallery tags the 380×780 frame card with testID `mobile-v2-pixel-frame`,
// so the impl PNG is a native 380×780 capture that aligns 1:1 with the
// design artboard — no full-page screenshot, no fixed-rectangle crop, and
// therefore no crop-misalignment drift inflating the pixel-diff.
async function shotFrame(page: Page, name: string): Promise<void> {
  await waitForFonts(page);
  await page
    .getByTestId("mobile-v2-pixel-frame")
    .first()
    .screenshot({ path: path.join(OUT_DIR, `${name}.png`) });
}

test("capture design canvas — full overview", async ({ page }) => {
  await page.goto(DESIGN_URL, { waitUntil: "networkidle", timeout: 60_000 });
  // The demo uses Babel-standalone; give it time to compile + render.
  // eslint-disable-next-line no-restricted-syntax -- Keep the separate prototype's initial capture timing. See #1417.
  await page.waitForTimeout(4000);
  await shot(page, "design-canvas-fullpage");
});

test("capture design live-app — login starting screen", async ({ page }) => {
  await page.goto(DESIGN_LIVE_URL, { waitUntil: "networkidle", timeout: 60_000 });
  // eslint-disable-next-line no-restricted-syntax -- Keep the separate prototype's selected-screen capture timing. See #1417.
  await page.waitForTimeout(4000);
  await shot(page, "design-live-login");
});

const IMPL_SCREENS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["login", "Login"],
  ["signup", "Signup"],
  ["role-select", "Role select"],
  ["checklist", "Pre-shift checklist"],
  ["kyc-docs", "KYC · docs"],
  ["kyc-vehicle", "KYC · vehicle"],
  ["kyc-vehicle-photos", "KYC · vehicle photos"],
  ["cleaning", "Cleaning attestation"],
  ["pre-shift-gate", "Pre-shift gate"],
  ["tasks", "Tasks"],
  ["route", "Route"],
  ["pod", "POD composer"],
  ["stop-detail", "Stop detail"],
  ["pickups", "Pickups"],
  ["pickup-detail", "Pickup detail"],
  ["trips", "Trips"],
  ["map", "Map"],
  ["cod-ledger", "COD ledger"],
  ["wallet", "Wallet"],
  ["loader-today", "Loader today"],
  ["loader-manifest", "Loader manifest"],
  ["bay-board", "Bay board"],
  ["inbound-dock", "Inbound dock"],
  ["bay-detail", "Bay detail"],
  ["manifest-detail", "Manifest detail"],
  ["rider-today", "Rider today"],
  ["supervisor", "Supervisor queue"],
  ["inbox", "Inbox"],
  ["sync-queue", "Sync queue"],
  ["more", "More"],
  ["settings", "Settings"],
  ["profile", "Profile"],
]);

for (const [id, label] of IMPL_SCREENS) {
  test(`impl screen · ${id}`, async ({ page, baseURL }) => {
    // baseURL is the FieldOps app server from servers.js.
    await page.goto(`${baseURL}${IMPL_GALLERY_URL}`, { waitUntil: "domcontentloaded" });
    const screen = page.getByText(new RegExp(`^${label}$`)).first();
    await screen.click();
    // The active rail entry uses the gallery's semibold weight.
    await expect(screen).toHaveCSS("font-weight", "600");
    await shotFrame(page, `impl-${id}`);
  });
}

// Sheet captures — opens each sheet from the gallery via its "Open <name>
// sheet" button and screenshots the phone frame with the bottom-sheet
// rendered. The pixel-diff harness pairs `impl-sheet-<id>.png` with
// `design-sheet-<id>.png` (captured by design-anchors.capture.ts via
// the `sh-*` artboards). Naming aligns with the gallery `SHEETS` table in
// `tests/fieldops-e2e/mobile-v2-gallery-flows.spec.ts` so adding a sheet
// here only requires matching entries in both files.
const IMPL_SHEETS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ["cash-drop", "Cash drop"],
  ["break", "Break"],
  ["incident", "Incident"],
  ["return", "Return"],
  ["reassign", "Reassign"],
  ["reschedule", "Reschedule"],
  ["receive", "Receive"],
  ["transfer", "Transfer"],
  ["damage-hold", "Damage hold"],
  ["eod-recon", "EOD recon"],
  ["support", "Support"],
  ["switch-lang", "Language"],
  ["permissions", "Permissions"],
]);

for (const [id, chipLabel] of IMPL_SHEETS) {
  test(`impl sheet · ${id}`, async ({ page, baseURL }) => {
    await page.goto(`${baseURL}${IMPL_GALLERY_URL}`, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("button", { name: new RegExp(`Open ${chipLabel} sheet`, "i") })
      .first()
      .click();
    // Wait for the bottom sheet primitive to render (it always exposes a
    // "Close sheet" button when open).
    await expect(page.getByRole("button", { name: /Close sheet/i }).first()).toBeVisible();
    await shotFrame(page, `impl-sheet-${id}`);
  });
}
