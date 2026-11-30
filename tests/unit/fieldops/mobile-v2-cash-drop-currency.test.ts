/** @jest-environment jsdom */
import * as React from "react";
import { render, screen } from "@testing-library/react";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  MobileV2CodLedgerScreen,
  projectMobileV2CodLedgerTotals,
} from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import { projectMobileV2SyncQueueEntries } from "../../../apps/fieldops/src/mobile-v2-connectivity";
import {
  formatMobileV2CurrencyCompact,
  resolveMobileV2CodHandover,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import {
  drainMobileV2Outbox,
  mapFieldopsCashDropEnvelope,
  mobileV2CashDropMatchesWrite,
  signFieldopsCashDrop,
  type MobileV2OutboxDrainBundle,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const routeRunId = "3293537c-5120-4379-866e-43121c785ded";
const decisionId = "c4c6499a-778e-42f1-9f3f-6af618047aba";

const aedStops = [
  { id: "stop-1", seq: 1, customer: "Fixture customer", state: "paid" as const, amount: 100, currency: "AED" },
];
const totals = projectMobileV2CodLedgerTotals(aedStops, "SAR");
const aedHandover = resolveMobileV2CodHandover(totals, { amount: 0, currency: "SAR" })!;
const input = {
  p_expected_amount: aedHandover.amount,
  p_actual_amount: aedHandover.amount,
  p_currency: aedHandover.currency,
  p_route_run_id: routeRunId,
  p_supervisor_name: null,
  p_photo_id: null,
};

const readback = {
  expected_sar: 0,
  safe_location: "Fixture safe",
  latest_drop: {
    decision_log_id: decisionId,
    state: "balanced",
    expected_sar: 100,
    actual_sar: 100,
    variance_sar: 0,
    currency: "AED",
  },
};

function client(rpc: ReturnType<typeof jest.fn>): SupabaseClient {
  return { schema: () => ({ rpc }) } as unknown as SupabaseClient;
}

test("the cash handover sends the route currency and validates the saved readback", async () => {
  const rpc = jest.fn().mockResolvedValue({
    data: { ok: true, decision_log_id: decisionId, currency: "AED" }, error: null,
  });
  const write = await signFieldopsCashDrop({ supabase: client(rpc), activeRole: "driver" }, input);

  expect(rpc).toHaveBeenCalledWith("sign_fieldops_cash_drop_v2", {
    ...input, p_currency: "AED", p_idempotency_key: expect.any(String),
  });
  expect(write.currency).toBe("AED");
  expect(mobileV2CashDropMatchesWrite(mapFieldopsCashDropEnvelope(readback).lastDrop, write, 100, 100)).toBe(true);
  const wrongCurrency = { ...readback, latest_drop: { ...readback.latest_drop, currency: "SAR" } };
  expect(mobileV2CashDropMatchesWrite(mapFieldopsCashDropEnvelope(wrongCurrency).lastDrop, write, 100, 100)).toBe(false);
});

test("the Arabic latest-handoff card renders the stored AED in its own direction on a SAR ledger", () => {
  render(React.createElement(MobileV2CodLedgerScreen, {
    theme: MOBILE_V2_THEMES.light,
    locale: "ar-SA",
    collected: 0,
    expected: 0,
    stops: [],
    currency: "SAR",
    lastHandoff: mapFieldopsCashDropEnvelope(readback).lastDrop ?? null,
  }));

  const amounts = screen.getAllByText(formatMobileV2CurrencyCompact(100, "AED"));
  expect(amounts).toHaveLength(2);
  expect(amounts.map((amount) => amount.getAttribute("dir"))).toEqual(["ltr", "ltr"]);
  expect(screen.queryByText(formatMobileV2CurrencyCompact(100, "SAR"))).toBeNull();
});

test("new AED entries replay through v2 and previously queued entries replay through v1", async () => {
  const legacyArgs = {
    p_expected_sar: 25,
    p_actual_sar: 25,
    p_supervisor_name: null,
    p_photo_id: null,
    p_idempotency_key: "d02f40d5-9a38-4c27-a089-2d316eb9f348",
  };
  const entries: Array<{ rpc: string; args: Record<string, unknown> }> = [
    { rpc: "sign_fieldops_cash_drop_v1", args: legacyArgs },
  ];
  const outbox: MobileV2OutboxDrainBundle = {
    async enqueue(entry) { entries.push(entry); },
    async countPending() { return entries.length; },
    async sync(execute) {
      for (const entry of entries) await execute(entry.rpc, entry.args);
      return { attempted: entries.length, succeeded: entries.length, failed: 0, dead: 0 };
    },
  };
  const offline = jest.fn().mockResolvedValue({ data: null, error: { message: "Network request failed" } });
  await expect(signFieldopsCashDrop({ supabase: client(offline), activeRole: "driver", outbox }, input))
    .rejects.toThrow("sign_fieldops_cash_drop_v2");

  const queued = entries.map((entry, index) => ({
    ...entry, id: String(index), status: "queued" as const, created_at: "2026-01-01T00:00:00Z",
  }));
  expect(projectMobileV2SyncQueueEntries(queued)).toEqual([
    expect.objectContaining({ kind: "cash.drop", stopId: "cash-drop 25/25 SAR" }),
    expect.objectContaining({ kind: "cash.drop", stopId: "cash-drop 100/100 AED" }),
  ]);

  const online = jest.fn().mockResolvedValue({ data: { ok: true }, error: null });
  const result = await drainMobileV2Outbox({ supabase: client(online), outbox });
  expect(result.succeeded).toBe(2);
  expect(online).toHaveBeenNthCalledWith(1, "sign_fieldops_cash_drop_v1", legacyArgs);
  expect(online).toHaveBeenNthCalledWith(2, "sign_fieldops_cash_drop_v2", {
    ...input, p_currency: "AED", p_idempotency_key: entries[1]?.args.p_idempotency_key,
  });
});
