import { describe, expect, it } from "vitest";
import { resolveEntitlementState } from "./entitlements";

describe("resolveEntitlementState", () => {
  it.each([
    ["healthy", { subscription_status: "active" }],
    ["trial", { subscription_status: "trialing" }],
    ["past_due", { subscription_status: "past_due" }],
    ["suspended", { billing_status: "suspended" }],
    ["soft_limit", { usage: [{ within_plan: false, enforced: false }] }],
    ["hard_limit", { usage: [{ within_plan: false, enforced: true }] }],
  ] as const)("returns %s", (expected, input) =>
    expect(resolveEntitlementState(input)).toBe(expected),
  );
});
