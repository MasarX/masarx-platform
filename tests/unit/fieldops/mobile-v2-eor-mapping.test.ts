// Unit coverage for `mapFieldopsEorEnvelope` — the pure mapper behind
// `useFieldopsEorRpc`.
//
// Engineering re-audit E7 (hidden mock): older `resolve_fieldops_eor_v1`
// only `{summary, checklist, performance_note}` — it never emits
// `route_label` or a `recon` block (proven by migration 202605120200 and
// the pgTAP envelope-shape assertion 0zq). The previous per-field mapper
// fell `routeLabel` and every `recon` field through to the typed fixture,
// so in the production native shell it unconditionally substituted the
// fixture route id (`RT-2026-0502-A`) and recon (42 parcels / 1,240 SAR)
// and presented them as LIVE shift data — and worse, fed the fabricated
// recon into the REAL `submit_fieldops_eod_recon_v1` decision_log write.
//
// These tests pin the honest-degrade contract: a real resolver envelope
// must NOT yield the fixture route/recon. `routeLabel` degrades to "" and
// `recon` to `null`; a partial recon object is rejected wholesale (never
// fabricated field-by-field). The fixture is reachable only via preview
// mode / a genuinely-absent resolver (covered by the hook, not here).

import {
  fieldopsEodReconRequest,
  fieldopsSurfaceQuery,
  mapFieldopsEorEnvelope,
  type MobileV2EorEnvelope,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import type {
  MobileV2EorChecklistItem,
  MobileV2EorSummary,
} from "../../../apps/fieldops/src/mobile-v2-eor-screen";

// The hand-back checklist is process chrome (same four steps for every
// tenant), so it is a legitimate typed-shape fallback.
const FIXTURE_CHECKLIST: ReadonlyArray<MobileV2EorChecklistItem> = Object.freeze([
  Object.freeze({ id: "parcels", icon: "package" as const, label: "Returned undelivered parcels", sub: "14 parcels in vehicle" }),
  Object.freeze({ id: "cash", icon: "cash" as const, label: "Hand over COD cash", sub: "1,240 ؋ collected" }),
  Object.freeze({ id: "devices", icon: "shield" as const, label: "Plug in handheld + scanner", sub: "Battery report uploaded" }),
  Object.freeze({ id: "sync", icon: "cloud-up" as const, label: "Final sync", sub: "3 writes pending" }),
]);

const FIXTURE_SUMMARY: MobileV2EorSummary = Object.freeze({ delivered: 28, total: 42, failed: 3 });

// A representative preview fixture — mirrors MOBILE_V2_PREVIEW_EOR. Its
// `routeLabel` + `recon` are fabricated business data; if the mapper ever
// leaks them behind a live resolver response the assertions below catch it.
const FIXTURE: MobileV2EorEnvelope = Object.freeze({
  summary: FIXTURE_SUMMARY,
  checklist: FIXTURE_CHECKLIST,
  performanceNote: "You're 12% above team average for on-time delivery this week.",
  routeLabel: "RT-2026-0502-A",
  recon: Object.freeze({
    parcelsCount: 42,
    mismatchCount: 0,
    cashDeclared: 1240,
    cashCounted: 1240,
    walletStatus: "synced",
  }),
  lastRecon: null,
});

// Minimal real-resolver envelope: real today
// summary + the static hand-back checklist + a NULL performance note, and
// NO `route_label` / `recon` keys at all.
function realResolverEnvelope(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    summary: { delivered: 19, total: 24, failed: 2 },
    checklist: [
      { id: "parcels", icon: "package", label: "Returned undelivered parcels", sub: "5 parcels in vehicle" },
      { id: "cash", icon: "cash", label: "Hand over COD cash", sub: "See cash drop" },
      { id: "devices", icon: "shield", label: "Plug in handheld + scanner", sub: "Battery report uploaded" },
      { id: "sync", icon: "cloud-up", label: "Final sync", sub: "Outbox check" },
    ],
    performance_note: null,
    ...overrides,
  };
}

describe("FieldOps end-of-route cash by currency", () => {
  const routeRunId = "046b311e-33d2-4d07-802f-694d8698a1eb";
  const key = "650fd731-b661-43b2-8d7c-7cd3380db95f";
  const buckets = [
    { currency: "AED", declared: 40.25, counted: 35.25 },
    { currency: "SAR", declared: 125.5, counted: 130.5 },
  ];
  const rawRecon = {
    route_run_id: routeRunId,
    parcels_count: 21,
    mismatch_count: 0,
    cash_declared: 165.75,
    cash_counted: 165.75,
    wallet_status: "synced",
  };

  test("the submission uses each currency entry and the route, without the legacy sum", () => {
    const { recon } = mapFieldopsEorEnvelope(realResolverEnvelope({
      recon: { ...rawRecon, cash_by_currency: buckets },
    }), FIXTURE);
    expect(recon).not.toBeNull();
    expect(fieldopsEodReconRequest(recon!, key)).toEqual({
      rpc: "submit_fieldops_eod_recon_v2",
      params: {
        p_parcels_count: 21,
        p_mismatch_count: 0,
        p_cash_by_currency: buckets,
        p_wallet_status: "synced",
        p_route_run_id: routeRunId,
        p_idempotency_key: key,
      },
    });
  });

  test("an older resolver still uses the legacy write, but invalid currency entries cannot fall through to it", () => {
    const legacy = mapFieldopsEorEnvelope(realResolverEnvelope({ recon: rawRecon }), FIXTURE);
    expect(fieldopsEodReconRequest(legacy.recon!, key).rpc).toBe("submit_fieldops_eod_recon_v1");
    const malformed = mapFieldopsEorEnvelope(realResolverEnvelope({
      recon: { ...rawRecon, cash_by_currency: [buckets[0], buckets[0]] },
    }), FIXTURE);
    expect(malformed.recon?.cashByCurrency).toBeNull();
    expect(() => fieldopsEodReconRequest(malformed.recon!, key)).toThrow(/malformed payload/);
  });

  test.each([
    ["en", "Hand over cash", "collected", "ltr", "latn"],
    ["ar", "تسليم النقد", "تم تحصيل", "rtl", "arab"],
  ])("the %s checklist labels both currency amounts in its reading direction", (locale, title, collected, direction, nu) => {
    const mockNative = () => ({ Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View" });
    jest.doMock("react-native", mockNative);
    jest.doMock("../../../apps/fieldops/node_modules/react-native", mockNative, { virtual: true });
    jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: "FxIcon" }));
    jest.doMock("../../../apps/fieldops/src/mobile-v2-primitives", () => ({
      FxButton: "FxButton", FxCard: "FxCard", FxCol: "FxCol", FxMetric: "FxMetric", FxRow: "FxRow", FxSectionHead: "FxSectionHead",
    }));
    const { MobileV2EorScreen } = require("../../../apps/fieldops/src/mobile-v2-eor-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-eor-screen");
    const { recon, checklist, summary, lastRecon } = mapFieldopsEorEnvelope(realResolverEnvelope({
      recon: { ...rawRecon, cash_by_currency: buckets },
      last_recon: {
        ...rawRecon, cash_declared: 0, cash_counted: 0, cash_variance: 0,
        decision_log_id: key, state: "with_variances", cash_by_currency: buckets,
      },
    }), FIXTURE);
    const screen = MobileV2EorScreen({
      theme: MOBILE_V2_THEMES.light, locale, timeZone: null, checklist, summary, lastRecon,
      cashByCurrency: recon?.cashByCurrency, checked: new Set(), onToggle: () => {},
    });
    function findCashText(node: unknown): { children: string; style: { writingDirection: string } } | undefined {
      if (Array.isArray(node)) return node.map(findCashText).find(Boolean);
      const { type } = (node ?? {}) as { type?: unknown };
      // The account kit's rows are read as drawn.
      if (typeof type === "function" && /^Ak[A-Z]/.test(type.name)) {
        return findCashText(type((node as { props: unknown }).props));
      }
      const { props } = (node ?? {}) as { props?: { children: unknown; style: { writingDirection: string } } };
      if (props && typeof props.children === "string" && props.children.includes("AED")) {
        return { ...props, children: props.children };
      }
      return props && findCashText(props.children);
    }
    const subtitle = findCashText(screen);
    const [aed, sar] = subtitle?.children.split("\n") ?? [];
    expect(subtitle?.style.writingDirection).toBe(direction);
    expect(aed).toContain(collected);
    const amount = (currency: string, value: number) =>
      `\u2068${new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "code", numberingSystem: nu }).format(value)}\u2069`;
    expect(aed).toContain(amount("AED", 40.25));
    expect(sar).toContain(amount("SAR", 125.5));
    const rendered = JSON.stringify(screen);
    expect(rendered).toContain(title);
    expect(rendered).toContain(amount("AED", -5));
    expect(rendered).toContain(amount("SAR", 5));
    for (const aggregate of new Set(["165.75", "١٦٥٫٧٥", new Intl.NumberFormat(locale).format(165.75)])) {
      expect(rendered).not.toContain(aggregate);
    }

    const { recon: missingCurrency } = mapFieldopsEorEnvelope(realResolverEnvelope({
      recon: { ...rawRecon, cash_by_currency: null },
    }), FIXTURE);
    const blocked = MobileV2EorScreen({
      theme: MOBILE_V2_THEMES.light, locale, timeZone: null, checklist, summary,
      cashByCurrency: missingCurrency?.cashByCurrency,
      checked: new Set(checklist.map(({ id }) => id)), onToggle: () => {},
    });
    expect(JSON.stringify(blocked)).toContain('"disabled":true');
    expect(JSON.stringify(blocked)).toContain(locale === "ar"
      ? "اطلب من فريق التوزيع تصحيح عملة المبلغ المحصّل"
      : "Ask dispatch to correct the collection currency");

    const unknownCounts = buckets.map((bucket) => ({ ...bucket, counted: null }));
    const { recon: historical, lastRecon: historicalReadback } = mapFieldopsEorEnvelope(realResolverEnvelope({
      recon: { ...rawRecon, cash_by_currency: unknownCounts, legacy_cash_counted: 120.75 },
      last_recon: {
        ...rawRecon, cash_counted: 120.75, cash_variance: -45,
        decision_log_id: key, state: "with_variances",
        cash_by_currency: unknownCounts, legacy_cash_counted: 120.75,
      },
    }), FIXTURE);
    const historicalScreen = MobileV2EorScreen({
      theme: MOBILE_V2_THEMES.light, locale, timeZone: null, checklist, summary, lastRecon: historicalReadback,
      cashByCurrency: historical?.cashByCurrency, legacyCashCounted: historical?.legacyCashCounted,
      checked: new Set(checklist.map(({ id }) => id)), onToggle: () => {},
    });
    expect(JSON.stringify(historicalScreen)).toContain('"disabled":false');
    const legacyAmount = locale === "ar" ? "١٢٠٫٧٥" : "120.75";
    const amountForms = [...new Set(["120.75", "١٢٠٫٧٥", new Intl.NumberFormat(locale).format(120.75)])];
    const childStrings = JSON.stringify(historicalScreen).match(/"(?:children|sub|title)":"[^"]*"/g) ?? [];
    expect(childStrings.filter((child) => amountForms.some((form) => child.includes(form)))).toHaveLength(2);
    expect(childStrings.filter((child) => child.includes(legacyAmount))).toHaveLength(2);
    expect(childStrings.filter((child) => child.includes("\u2068" + legacyAmount + "\u2069"))).toHaveLength(2);
  });
});

describe("mapFieldopsEorEnvelope — E7 honest-degrade", () => {
  test("a real resolver envelope does NOT return the fixture route label", () => {
    const mapped = mapFieldopsEorEnvelope(realResolverEnvelope(), FIXTURE);
    // resolve_fieldops_eor_v1 emits no `route_label` → honest empty string.
    expect(mapped.routeLabel).toBe("");
    expect(mapped.routeLabel).not.toBe(FIXTURE.routeLabel);
  });

  test("a real resolver envelope does NOT return the fixture recon block", () => {
    const mapped = mapFieldopsEorEnvelope(realResolverEnvelope(), FIXTURE);
    // resolve_fieldops_eor_v1 emits no `recon` → honest null, never the
    // fabricated fixture recon that would otherwise feed the real
    // submit_fieldops_eod_recon_v1 decision_log write.
    expect(mapped.recon).toBeNull();
  });

  test("the real today summary passes through, not the fixture summary", () => {
    const mapped = mapFieldopsEorEnvelope(realResolverEnvelope(), FIXTURE);
    expect(mapped.summary).toEqual({ delivered: 19, total: 24, failed: 2 });
    expect(mapped.summary).not.toEqual(FIXTURE.summary);
  });

  test("a NULL performance_note degrades to null, not the fixture note", () => {
    const mapped = mapFieldopsEorEnvelope(realResolverEnvelope(), FIXTURE);
    expect(mapped.performanceNote).toBeNull();
    expect(mapped.performanceNote).not.toBe(FIXTURE.performanceNote);
  });

  test("a resolver-supplied performance note + route label pass through honestly", () => {
    const mapped = mapFieldopsEorEnvelope(
      realResolverEnvelope({
        performance_note: "On-time 96% today",
        route_label: "RT-2026-0701-C",
      }),
      FIXTURE,
    );
    expect(mapped.performanceNote).toBe("On-time 96% today");
    expect(mapped.routeLabel).toBe("RT-2026-0701-C");
  });

  test("a full resolver-supplied recon block maps through honestly", () => {
    const routeRunId = "046b311e-33d2-4d07-802f-694d8698a1eb";
    const mapped = mapFieldopsEorEnvelope(
      realResolverEnvelope({
        recon: {
          parcels_count: 21,
          mismatch_count: 1,
          cash_declared: 880,
          cash_counted: 875,
          wallet_status: "stale",
          route_run_id: routeRunId,
        },
      }),
      FIXTURE,
    );
    expect(mapped.recon).toEqual({
      parcelsCount: 21,
      mismatchCount: 1,
      cashDeclared: 880,
      cashCounted: 875,
      walletStatus: "stale",
      routeRunId,
    });
    // It is the resolver's recon, not the fixture's.
    expect(mapped.recon?.parcelsCount).not.toBe(FIXTURE.recon?.parcelsCount);
  });

  test("a route-scoped last_recon maps through honestly", () => {
    const routeRunId = "046b311e-33d2-4d07-802f-694d8698a1eb";
    const mapped = mapFieldopsEorEnvelope(
      realResolverEnvelope({
        last_recon: {
          decision_log_id: "650fd731-b661-43b2-8d7c-7cd3380db95f",
          state: "with_variances",
          route_run_id: routeRunId,
          parcels_count: 22,
          mismatch_count: 2,
          cash_declared: 910,
          cash_counted: 900,
          cash_variance: -10,
          wallet_status: "stale",
          submitted_at: "2026-05-27T08:30:00.000Z",
        },
      }),
      FIXTURE,
    );

    expect(mapped.lastRecon).toEqual({
      decisionLogId: "650fd731-b661-43b2-8d7c-7cd3380db95f",
      state: "with_variances",
      routeRunId,
      parcelsCount: 22,
      mismatchCount: 2,
      cashDeclared: 910,
      cashCounted: 900,
      cashVariance: -10,
      walletStatus: "stale",
      submittedAt: "2026-05-27T08:30:00.000Z",
    });
  });

  test("a partial last_recon is rejected wholesale", () => {
    const mapped = mapFieldopsEorEnvelope(
      realResolverEnvelope({
        last_recon: {
          decision_log_id: "650fd731-b661-43b2-8d7c-7cd3380db95f",
          state: "clean",
          parcels_count: 22,
          mismatch_count: 0,
          cash_declared: 910,
          cash_counted: 910,
          wallet_status: "synced",
        },
      }),
      FIXTURE,
    );

    expect(mapped.lastRecon).toBeNull();
  });

  test("a PARTIAL recon block is rejected wholesale — never fabricated field-by-field", () => {
    // Missing `wallet_status` — the mapper must not borrow the fixture's
    // wallet status (or any other field) to complete a partial object.
    const mapped = mapFieldopsEorEnvelope(
      realResolverEnvelope({
        recon: { parcels_count: 21, mismatch_count: 1, cash_declared: 880, cash_counted: 875 },
      }),
      FIXTURE,
    );
    expect(mapped.recon).toBeNull();
  });

  test("a non-numeric recon field is rejected wholesale", () => {
    const mapped = mapFieldopsEorEnvelope(
      realResolverEnvelope({
        recon: {
          parcels_count: 21,
          mismatch_count: 1,
          cash_declared: "880",
          cash_counted: 875,
          wallet_status: "synced",
        },
      }),
      FIXTURE,
    );
    expect(mapped.recon).toBeNull();
  });

  // #600: retired "a null payload returns the fixture summary and
  // checklist"; live mode errors.
  test("live mode: a malformed (non-object) resolver payload is an error, never the fixture", () => {
    expect(() => mapFieldopsEorEnvelope(null, FIXTURE)).toThrow(/malformed payload/);
  });

  test("showcase mode: the same malformed input still renders the fixture", async () => {
    const readLive = jest.fn(async () => mapFieldopsEorEnvelope(null, FIXTURE));
    const query = fieldopsSurfaceQuery(null, FIXTURE, readLive);
    expect(query.initialData).toBe(FIXTURE);
    await expect(query.queryFn()).resolves.toBe(FIXTURE);
    expect(readLive).not.toHaveBeenCalled();
  });

  test("the mapped envelope is frozen", () => {
    const mapped = mapFieldopsEorEnvelope(realResolverEnvelope(), FIXTURE);
    expect(Object.isFrozen(mapped)).toBe(true);
  });
});
