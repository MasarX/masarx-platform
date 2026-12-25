import {
  accepted,
  agreedPrice,
  isOpenRequest,
  isoToWallTime,
  parseAmount,
  paymentState,
  poolAnswer,
  settlementAmount,
  settlementKind,
  wallTimeToIso,
} from "../../apps/portal/app/marketplace/_partner/records";

describe("Portal partner records", () => {
  test("a time is typed and shown in the organization's time zone, also around a clock change", () => {
    expect(wallTimeToIso("2026-12-30T08:00", "Asia/Riyadh")).toBe("2026-12-30T05:00:00.000Z");
    expect(isoToWallTime("2026-12-30T05:00:00Z", "Asia/Riyadh")).toBe("2026-12-30T08:00");
    expect(wallTimeToIso("2026-03-29T04:00", "Europe/Berlin")).toBe("2026-03-29T02:00:00.000Z");
    expect(wallTimeToIso("", "Asia/Riyadh")).toBeNull();
  });

  test("prices accept Arabic digits and refuse anything that is not an amount", () => {
    expect(parseAmount("٧٥٠٫٥")).toBe(750.5);
    expect(parseAmount("1,850")).toBe(1850);
    for (const bad of ["", "abc", "-5", "1e9", null]) expect(parseAmount(bad)).toBeNull();
  });

  test("the agreed price uses the offer first and never makes up a currency", () => {
    expect(agreedPrice({ offer: { pricing: { amount: "980", currency: "AED", rate_basis: "day" } }, contract: { terms: { amount: 1 } } })).toEqual({ amount: 980, currency: "AED", basis: "day" });
    expect(agreedPrice({ contract: { terms: { amount: 40 } } })).toEqual({ amount: 40, currency: "", basis: "" });
    expect(agreedPrice({ offer: { pricing: { amount: 40 } }, request: { request_details: { currency: "KWD" } } })).toMatchObject({ currency: "KWD" });
    expect(agreedPrice({ offer: { pricing: {} } })).toBeNull();
  });

  test("a payment can be approved only for finished work with no open dispute and no reversal", () => {
    const contract = { settlement_mode_key: "auto_recorded_internal" };
    const done = { status: "completed" };
    expect(paymentState({ status: "executing" }, contract, [])).toBe("waiting");
    expect(paymentState(done, contract, [])).toBe("ready");
    expect(paymentState(done, contract, [{ status: "resolved" }])).toBe("ready");
    expect(paymentState(done, contract, [{ status: "under_review" }])).toBe("disputed");
    expect(paymentState(done, { settlement_mode_key: "manual_recorded" }, [])).toBe("manual");
    expect(paymentState({ status: "settled" }, contract, [{ status: "open" }])).toBe("paid");
    expect(paymentState({ ...done, metadata: { settlement_reversal: { reversed_at: "2026-12-25" } } }, contract, [])).toBe("reversed");
  });

  test("a payment row takes the amount of its own company and direction", () => {
    const work = { marketplace_work_package_id: "w1" };
    const batch = { kind: "billing", organization_id: "a", metadata: { ...work, direction: "credit" } };
    const events = [
      { organization_id: "b", direction: "credit", amount: 1, currency: "SAR", metadata: work },
      { organization_id: "a", direction: "debit", amount: 2, currency: "SAR", metadata: work },
      { organization_id: "a", direction: "credit", amount: "3.5", currency: "SAR", metadata: work },
    ];
    expect(settlementKind(batch)).toBe("payReversed");
    expect(settlementKind({ kind: "payout", metadata: { direction: "credit" } })).toBe("receive");
    expect(settlementAmount(batch, events)).toEqual({ amount: 3.5, currency: "SAR" });
    expect(settlementAmount(batch, [])).toBeNull();
  });

  test("open requests leave out closed, late and own ones", () => {
    const now = Date.parse("2026-12-25T00:00:00Z");
    const request = { status: "published", requester_organization_id: "other", expires_at: "2026-12-26T00:00:00Z" };
    expect(isOpenRequest(request, "me", now)).toBe(true);
    expect(isOpenRequest({ ...request, status: "awarded" }, "me", now)).toBe(false);
    expect(isOpenRequest({ ...request, expires_at: "2026-12-24T00:00:00Z" }, "me", now)).toBe(false);
    expect(isOpenRequest(request, "other", now)).toBe(false);
  });

  test("pool answers", () => {
    expect(poolAnswer("draft", undefined)).toBe("notSent");
    expect(poolAnswer("published", undefined)).toBe("waiting");
    expect(poolAnswer("awarded", undefined)).toBe("noOffer");
    expect(poolAnswer("negotiation", "countered")).toBe("offer");
    expect(poolAnswer("published", "withdrawn")).toBe("declined");
  });

  test("a refusal in a successful reply is an error with its code", async () => {
    await expect(accepted(Promise.resolve({ ok: false, error: { code: "request_expired" } }))).rejects.toMatchObject({ code: "request_expired" });
    await expect(accepted(Promise.resolve({ ok: true }))).resolves.toEqual({ ok: true });
  });
});
