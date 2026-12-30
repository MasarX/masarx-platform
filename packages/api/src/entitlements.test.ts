import { describe, expect, it } from "vitest";
import {
  assertEntitlementOperationAllowed,
  isEntitlementOperationAllowed,
  resolveEntitlementState,
} from "./entitlements";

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

  it.each([
    ["healthy", true],
    ["soft_limit", true],
    ["trial", true],
    ["hard_limit", false],
    ["past_due", false],
    ["suspended", false],
    ["unexpected", false],
  ] as const)("allows operational writes for %s: %s", (state, allowed) => {
    expect(isEntitlementOperationAllowed(state, "write")).toBe(allowed);
  });

  it.each(["read", "billing", "recovery"] as const)(
    "keeps %s available in a suspended tenant",
    (operation) => {
      expect(isEntitlementOperationAllowed("suspended", operation)).toBe(true);
    },
  );

  it("returns a stable safe error for a blocked write", () => {
    expect(() =>
      assertEntitlementOperationAllowed("past_due", "write"),
    ).toThrow("Tenant operations are read-only until billing is restored.");
    try {
      assertEntitlementOperationAllowed("suspended", "write");
    } catch (error) {
      expect(error).toMatchObject({ code: "tenant_entitlement_read_only" });
    }
  });
});
