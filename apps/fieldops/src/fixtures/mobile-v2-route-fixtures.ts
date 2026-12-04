// PREVIEW/DEV FIXTURE — DO NOT IMPORT IN PRODUCTION.
// See ./README.md for the production cutover procedure.

import type { LocaleCode } from "../i18n";
import { createMobileV2RouteEta } from "../mobile-v2-tasks-views";
import type { MobileV2RouteSavedView, MobileV2RouteStop } from "../mobile-v2-route-screen";
import type { MobileV2MapAlert } from "../mobile-v2-map-screen";

// Aligned to the design canvas s-route artboard so pixel-diff compares
// like-for-like: sequence numbers 01..06 (route start, not mid-shift),
// stop names/addresses/SLAs match design ScrRoute snapshot, statuses
// produce the same chip set (Delivered ×2, In progress ×1 highlighted,
// SLA risk + Try 2, Pending ×2). The longer "Tower 12 · Riyadh" /
// "Wurud District 4 · Riyadh" copy used previously dominated the
// pixel-diff with wrapping content that has no design analogue.
const STOPS: ReadonlyArray<Omit<MobileV2RouteStop, "sla"> & { readonly etaIso: string }> = Object.freeze([
  Object.freeze({
    id: "MX-2026-04421-001",
    seq: 1,
    customer: "Salem Al-Qahtani",
    address: "Al Olaya · 7821",
    etaIso: "2026-05-02T09:30:00Z",
    status: "done" as const,
    cod: 0,
    fragile: false,
    attempts: 1,
  }),
  Object.freeze({
    id: "MX-2026-04421-002",
    seq: 2,
    customer: "Layla Boutique",
    address: "King Fahd Rd · 102",
    etaIso: "2026-05-02T10:00:00Z",
    status: "done" as const,
    cod: 1840,
    codCurrency: "SAR",
    fragile: false,
    attempts: 1,
  }),
  Object.freeze({
    id: "MX-2026-04421-003",
    seq: 3,
    customer: "Hessa Al-Saud",
    address: "Al Murooj · 4419 · Apt 12",
    etaIso: "2026-05-02T11:30:00Z",
    status: "current" as const,
    cod: 320,
    codCurrency: "SAR",
    fragile: false,
    attempts: 1,
  }),
  Object.freeze({
    id: "MX-2026-04421-004",
    seq: 4,
    customer: "Tahani Pharmacy",
    address: "Olaya Tower · G-04",
    etaIso: "2026-05-02T10:15:00Z",
    status: "sla" as const,
    cod: 0,
    fragile: false,
    attempts: 2,
  }),
  Object.freeze({
    id: "MX-2026-04421-005",
    seq: 5,
    customer: "Khalid Al-Otaibi",
    address: "Olaya Tower · 18-B",
    etaIso: "2026-05-02T11:45:00Z",
    status: "pending" as const,
    cod: 210,
    codCurrency: "SAR",
    fragile: false,
    attempts: 1,
  }),
  Object.freeze({
    id: "MX-2026-04421-006",
    seq: 6,
    customer: "Reem Al-Mutairi",
    address: "Al Wurud · 226",
    etaIso: "2026-05-02T12:30:00Z",
    status: "pending" as const,
    cod: 0,
    fragile: false,
    attempts: 1,
  }),
]);

const VIEWS: ReadonlyArray<MobileV2RouteSavedView> = Object.freeze([
  Object.freeze({ id: "v-all", name: "All stops", emoji: "📍", builtin: true }),
  Object.freeze({ id: "v-sla", name: "SLA risk", emoji: "⏱️", builtin: true }),
  Object.freeze({ id: "v-cod", name: "COD only", emoji: "💵", builtin: true }),
  Object.freeze({ id: "v-failed", name: "Failed today", emoji: "🚫", builtin: true }),
  Object.freeze({
    id: "v-custom-north",
    name: "North loop (custom)",
    emoji: "⭐",
    builtin: false,
  }),
]);

const ROUTE = {
  activeView: VIEWS[0]!,
  views: VIEWS,
  // Aligned to design canvas s-route artboard: 12-stop micro-route with
  // chip labels "Sort: Route" / "Group: No grouping".
  totalStops: 12,
  searchValue: "",
  density: "comfy" as const,
  sortLabel: "Route",
  groupLabel: "No grouping",
  filterCount: 0,
  dirty: false,
  // COD chips render `<amount> ﷼` via `formatMobileV2CurrencyCompact`
  // (SAR → U+FDFC) — the canonical FieldOps Mobile V2 design symbol
  // (`flow-route.jsx` StopRow renders `{s.cod} ﷼`). No per-fixture
  // currency-word override; production cutover keeps the symbol
  // row-driven via `mobile_wallet_locale_policy`.
  currency: "SAR",
  // Aligned to design canvas s-map artboard: traffic warning + geofence
  // info chip pair (instead of weather chip) so pixel-diff compares the
  // same alert-chip set.
  mapAlerts: Object.freeze<MobileV2MapAlert[]>([
    Object.freeze({
      id: "a-traffic",
      text: "Heavy traffic · King Fahd Rd",
      icon: "alert" as const,
      tone: "warning" as const,
    }),
    Object.freeze({
      id: "a-geofence",
      text: "Geofence: Diplomatic Quarter",
      icon: "shield" as const,
      tone: "info" as const,
    }),
  ]),
  mapRouteId: "RT-2026-0502-A",
  mapPendingCount: 7,
  mapDistanceLeftKm: 38.4,
};

export function buildMobileV2PreviewRoute(locale: LocaleCode, timeZone?: string | null) {
  const projectEta = createMobileV2RouteEta(locale, timeZone);
  const rows = Object.freeze(STOPS.map(({ etaIso, ...stop }) => Object.freeze({ ...stop, ...projectEta(etaIso) })));
  // The map artboard shows three stops, with the third stop active.
  const mapDistances = [-1.5, -2.4, 0];
  const mapUpcoming = Object.freeze(mapDistances.map((distanceKm, index) => {
    const { id, seq, customer, address, sla, cod, codCurrency } = rows[index]!;
    return Object.freeze({ id, seq, customer, address, sla, cod, codCurrency, etaMin: 0, distanceKm });
  }));
  return Object.freeze({
    ...ROUTE,
    rows,
    mapUpcoming,
    mapActive: Object.freeze({ ...mapUpcoming[2]!, distanceKm: 0.6 }),
  });
}

export const MOBILE_V2_PREVIEW_ROUTE = buildMobileV2PreviewRoute("en");
