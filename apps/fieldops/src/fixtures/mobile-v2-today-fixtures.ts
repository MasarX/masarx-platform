// PREVIEW/DEV FIXTURE — DO NOT IMPORT IN PRODUCTION.
// See ./README.md for the production cutover procedure.

import { createFieldOpsTimeFormatter, type LocaleCode } from "../i18n";
import type { MobileV2TodayPreShiftBlocker } from "../mobile-v2-today-screen";

const TODAY = Object.freeze({
  done: 28,
  total: 42,
  pending: 11,
  failed: 3,
  slaRisk: 3,
  etaFinishIso: "2026-05-02T15:42:00Z",
  distanceKm: 42,
  codExpected: 4280,
  codCurrency: "SAR",
  blockers: Object.freeze<MobileV2TodayPreShiftBlocker[]>([]),
  activeStop: Object.freeze({
    id: "stop-1",
    seq: 17,
    customer: "Khalid Al-Hashimi",
    address: "Khalid bin Walid Tower · Al Olaya · Riyadh",
    etaIso: "2026-05-02T14:00:00Z",
    cod: 250,
    codCurrency: "SAR",
    fragile: false,
    parcels: 2,
  }),
});

export function buildMobileV2PreviewToday(locale: LocaleCode, timeZone?: string | null) {
  const clock = createFieldOpsTimeFormatter(locale, timeZone);
  const { etaFinishIso, activeStop: { etaIso, ...stop }, ...summary } = TODAY;
  return Object.freeze({
    ...summary,
    etaFinish: clock.format(new Date(etaFinishIso)),
    activeStop: Object.freeze({ ...stop, sla: clock.format(new Date(etaIso)) }),
  });
}

export const MOBILE_V2_PREVIEW_TODAY = buildMobileV2PreviewToday("en");
