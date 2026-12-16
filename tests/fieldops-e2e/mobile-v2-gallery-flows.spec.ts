// Mobile V2 gallery browser tests. Entry is the audit gallery URL
// (`/?v2=preview&gallery=1`) — the route exposed by `mobile-v2-preview-
// gallery.tsx` to show every screen + every inline sheet without
// requiring a full driver shell + RPC stack. Every navigation is a tap
// on the visible left-rail picker (or a chip in the Sheets row). No
// `page.goto('/mobile/...')` shortcuts and no state injection.
//
// The spec is split into two passes:
//   1) screen pass — taps each gallery entry, asserts it is selected
//      and its own content rendered in the phone frame, screenshots.
//   2) sheet pass — taps each sheet chip, asserts the bottom sheet
//      opens in the phone frame, screenshots, dismisses via the close button.

import { test, expect, type Locator, type Page } from "@playwright/test";
import path from "node:path";

const GALLERY_URL = "/?v2=preview&gallery=1";
const SCREENSHOT_DIR = path.resolve(
  __dirname,
  "__screenshots__",
  "mobile-v2-gallery",
);

// Gallery uses a two-pane layout (rail + 390×844 phone frame) so the
// viewport must be wide enough for both. 1280×900 keeps headless render
// stable across CI and local.
test.use({
  viewport: { width: 1280, height: 900 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: false,
});

interface ScreenSpec {
  readonly id: string;
  readonly label: string;
  /**
   * Text only the selected screen puts in the phone frame: the gallery
   * entry's app-bar sub (or title when it has no sub), or, for screens
   * with no app bar, text from that screen's own source. A string must
   * match one element's whole text.
   */
  readonly heading: string | RegExp;
  /** Screen body content expected inside the phone frame. */
  readonly assertion?: RegExp;
}

// Every check below searches only inside `mobile-v2-pixel-frame`. The rail
// always shows the section headers, every entry label and every sheet
// chip, so a page-wide search could pass without the click doing anything
// (#2151 review).
const SCREENS: ReadonlyArray<ScreenSpec> = Object.freeze([
  { id: "login", label: "Login", heading: /Employee ID|Verify your phone/i },
  { id: "signup", label: "Signup", heading: "Step 1 of 3 · Phone", assertion: /Sign-up|Step 1 of 3/i },
  { id: "role-select", label: "Role select", heading: "Warehouse loader", assertion: /Pick a role|Driver/i },
  { id: "checklist", label: "Pre-shift checklist", heading: "2-min vehicle + safety check", assertion: /Fuel|Tires/i },
  { id: "kyc-docs", label: "KYC · docs", heading: "Step 1 of 4 · KYC", assertion: /National ID|Driving licence/i },
  { id: "kyc-vehicle", label: "KYC · vehicle", heading: "Step 2 of 4 · Istimara", assertion: /Plate|Istimara/i },
  { id: "kyc-vehicle-photos", label: "KYC · vehicle photos", heading: "Step 3 of 4 · 4 angles", assertion: /Front|Rear|Plate visible/i },
  { id: "cleaning", label: "Cleaning attestation", heading: "Step 4 of 4 · Daily attestation", assertion: /Cabin|Cargo bay/i },
  { id: "pre-shift-gate", label: "Pre-shift gate", heading: "Before you start", assertion: /Refresh vehicle photos|Daily cleaning check/ },
  { id: "tasks", label: "Tasks", heading: "11 of 11 for Driver · smart" },
  { id: "route", label: "Route", heading: "12 of 12 · route sequence", assertion: /Filters|Sort:/i },
  { id: "pod", label: "POD composer", heading: /Khalid Al-Otaibi/ },
  { id: "stop-detail", label: "Stop detail", heading: "SLA 11:30 · arriving now" },
  { id: "pickups", label: "Pickups", heading: "3 pending · 3/47 parcels" },
  { id: "pickup-detail", label: "Pickup detail", heading: "PCK-7741 · 10:00–12:00" },
  { id: "trips", label: "Trips", heading: "Line-haul · inter-hub" },
  { id: "map", label: "Map", heading: "RT-2026-0502-A · 7 pending · 38.4 km left", assertion: /RT-RUH|pending/i },
  { id: "cod-ledger", label: "COD ledger", heading: "7 cash stops · 4,300 SAR expected", assertion: /Collected|Expected/i },
  { id: "wallet", label: "Wallet", heading: "Pay & earnings" },
  { id: "loader-today", label: "Loader today", heading: "Bay B · Wave 3 · 06:40", assertion: /Bay B|Wave|Cut-off/i },
  { id: "loader-manifest", label: "Loader manifest", heading: "9 parcels · 3 routes", assertion: /STP-00|scanned/i },
  { id: "bay-board", label: "Bay board", heading: "Riyadh hub · 5 docks", assertion: /Bay A|Loading|Free|Waiting/i },
  { id: "inbound-dock", label: "Inbound dock", heading: "2 trucks expected", assertion: /TRIP-99|In transit|Arrived/i },
  { id: "bay-detail", label: "Bay detail", heading: "RT-2026-0502-A", assertion: /Al Olaya|RT-OL-08/i },
  { id: "manifest-detail", label: "Manifest detail", heading: "Manifest · 8 parcels", assertion: /WB-RYD-7740|PCL-44/i },
  { id: "rider-today", label: "Rider today", heading: "Bike · DRV-2041 · Online", assertion: /Omar|TK-77/i },
  { id: "supervisor", label: "Supervisor queue", heading: "4 pending · Omar Al-Saadi", assertion: /Reem Al-Shehri|cod_variance|COD variance/i },
  { id: "inbox", label: "Inbox", heading: "2 unread", assertion: /SLA risk|Route reordered/i },
  { id: "sync-queue", label: "Sync queue", heading: "Pending writes · outbox", assertion: /pending|last synced/i },
  { id: "more", label: "More", heading: "Theme · roles · support tools · sign out" },
  { id: "settings", label: "Settings", heading: "Settings", assertion: /English|Metric/i },
  { id: "profile", label: "Profile", heading: "DRV-2041 · Driver · RYD-4421", assertion: /Omar Al-Saadi|DRV-2041/i },
]);

interface SheetSpec {
  readonly id: string;
  readonly chipLabel: string;
  /** Sheet content expected inside the phone frame. */
  readonly assertion: RegExp;
}

const SHEETS: ReadonlyArray<SheetSpec> = Object.freeze([
  { id: "break", chipLabel: "Break", assertion: /Take a break|Break in progress/i },
  { id: "incident", chipLabel: "Incident", assertion: /Report incident/i },
  { id: "switch-lang", chipLabel: "Language", assertion: /English|العربية/i },
  { id: "support", chipLabel: "Support", assertion: /Dispatch chat/ },
  { id: "reassign", chipLabel: "Reassign", assertion: /Reassign stop/ },
  { id: "reschedule", chipLabel: "Reschedule", assertion: /Reschedule|window/i },
  { id: "receive", chipLabel: "Receive", assertion: /Receive inbound truck/ },
  { id: "transfer", chipLabel: "Transfer", assertion: /Inter-hub transfer/ },
  { id: "damage-hold", chipLabel: "Damage hold", assertion: /Damage \/ hold/ },
  { id: "eod-recon", chipLabel: "EOD recon", assertion: /End of route|parcels|reconcil/i },
  { id: "permissions", chipLabel: "Permissions", assertion: /Precise location|Camera/i },
  { id: "notif-prefs", chipLabel: "Notif prefs", assertion: /SLA risk|Route changes/i },
  { id: "return", chipLabel: "Return", assertion: /refused|wrong|damaged/i },
  { id: "cash-drop", chipLabel: "Cash drop", assertion: /Cash counted/i },
]);

async function gotoGallery(page: Page): Promise<void> {
  await page.goto(GALLERY_URL, { waitUntil: "domcontentloaded" });
  // The gallery rail renders the title text first — wait for it before
  // the first interaction so the React tree is hydrated.
  await expect(page.getByText(/FieldOps V2 · Gallery/i)).toBeVisible({ timeout: 30_000 });
}

function phoneFrame(page: Page): Locator {
  return page.getByTestId("mobile-v2-pixel-frame").first();
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), fullPage: true });
}

for (const screen of SCREENS) {
  test(`gallery · screen · ${screen.id} renders + screenshots`, async ({ page }) => {
    await gotoGallery(page);
    // Tap the rail entry — it's a Pressable rendered as text in the rail.
    const entry = page.getByText(new RegExp(`^${screen.label}$`)).first();
    await entry.click();
    // The active rail entry uses the gallery's semibold weight.
    await expect(entry).toHaveCSS("font-weight", "600");
    const frame = phoneFrame(page);
    await expect(frame.getByText(screen.heading, { exact: true }).first()).toBeVisible({
      timeout: 10_000,
    });
    if (screen.assertion) {
      await expect(frame.getByText(screen.assertion).first()).toBeVisible({ timeout: 10_000 });
    }
    await shot(page, `screen-${screen.id}`);
  });
}

for (const sheet of SHEETS) {
  test(`gallery · sheet · ${sheet.id} opens + screenshots + closes`, async ({ page }) => {
    await gotoGallery(page);
    // Open via the chip in the Sheets section.
    await page
      .getByRole("button", { name: new RegExp(`Open ${sheet.chipLabel} sheet`, "i") })
      .first()
      .click();
    const frame = phoneFrame(page);
    // The bottom-sheet primitive renders a Close button labelled "Close sheet".
    await expect(
      frame.getByRole("button", { name: /Close sheet/i }).first(),
    ).toBeVisible({ timeout: 10_000 });
    // Sheet-specific content check, inside the phone frame only.
    await expect(frame.getByText(sheet.assertion).first()).toBeVisible({
      timeout: 10_000,
    });
    await shot(page, `sheet-${sheet.id}`);
    // Dismiss to confirm onClose wiring works.
    await frame.getByRole("button", { name: /Close sheet/i }).first().click();
    await expect(
      page.getByRole("button", { name: /Close sheet/i }),
    ).toHaveCount(0, { timeout: 5_000 });
  });
}
