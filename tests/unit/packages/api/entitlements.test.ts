jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("react", () => ({ cache: (fn: unknown) => fn }));
const mockRpc = jest.fn();
jest.mock("@masarx/auth/server", () => ({
  getVerifiedAccessToken: jest.fn().mockResolvedValue({ accessToken: null }),
  createServerClient: jest.fn(() => ({ rpc: mockRpc })),
}));

import { createUiServerClient } from "../../../../packages/api/src/server";
import {
  canWriteOperations,
  createMobileUiClient,
  parseEntitlementSummary,
} from "../../../../packages/api/src/mobile";

const org = "00000000-0000-0000-0000-000000000001";
const other = "00000000-0000-0000-0000-000000000002";

beforeEach(() => mockRpc.mockReset());

test.each([
  ["browser/mobile", () => createMobileUiClient({ rpc: mockRpc } as never)],
  ["server", createUiServerClient],
] as const)(
  "%s requests one explicit organization and discards all other fields",
  async (_, create) => {
    const client = create();
    mockRpc.mockResolvedValue({
      data: {
        organization_id: org,
        state: "past_due",
        recovery_href: "/elsewhere",
        usage: [],
        billing_status: "active",
      },
      error: null,
    });
    await expect(client.entitlementSummary(org)).resolves.toStrictEqual({
      organization_id: org,
      state: "past_due",
    });
    expect(mockRpc).toHaveBeenCalledWith("ui_entitlement_summary_v1", {
      p_organization_id: org,
    });
    await expect(client.entitlementSummary(other)).rejects.toThrow(
      "tenant_entitlement_unavailable",
    );
    expect(mockRpc).toHaveBeenLastCalledWith("ui_entitlement_summary_v1", {
      p_organization_id: other,
    });
    mockRpc.mockResolvedValue({
      data: null,
      error: new Error("private@example.invalid"),
    });
    await expect(client.entitlementSummary(org)).rejects.toEqual(
      new Error("tenant_entitlement_unavailable"),
    );
    await expect(client.entitlementSummary("")).rejects.toThrow(
      "tenant_entitlement_unavailable",
    );
    expect(mockRpc).toHaveBeenCalledTimes(3);
  },
);

test.each([
  null,
  [],
  {},
  { organization_id: org },
  { state: "healthy" },
  { organization_id: other, state: "healthy" },
  { organization_id: org, state: "active" },
  { organization_id: org, state: ["healthy"] },
])("refuses an invalid or cross-tenant response %#", (value) => {
  expect(() => parseEntitlementSummary(value, org)).toThrow(
    "tenant_entitlement_unavailable",
  );
});

test.each([
  ["healthy", true],
  ["soft_limit", true],
  ["trial", true],
  ["hard_limit", false],
  ["past_due", false],
  ["suspended", false],
  ["unknown", false],
] as const)(
  "%s determines operational writes without billing details",
  (state, writable) => {
    expect(
      canWriteOperations(
        parseEntitlementSummary({ organization_id: org, state }, org).state,
      ),
    ).toBe(writable);
    expect(canWriteOperations(undefined)).toBe(false);
  },
);
