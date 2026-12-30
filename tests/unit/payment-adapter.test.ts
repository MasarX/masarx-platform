import {
  boundedRetry,
  nextDunningState,
  safePaymentErrorCode,
  verifyWebhookSignature,
} from "../../packages/billing/payment-adapter";

describe("payment adapter contracts", () => {
  test("accepts only the exact HMAC signature for the raw body", async () => {
    const body = '{"event_id":"evt-1"}';
    const secret = "synthetic-secret";
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = Array.from(
      new Uint8Array(
        await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
      ),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    await expect(verifyWebhookSignature(body, signature, secret)).resolves.toBe(
      true,
    );
    await expect(
      verifyWebhookSignature(`${body} `, signature, secret),
    ).resolves.toBe(false);
  });

  test.each([
    [
      { state: "due", attempt: 0, maxAttempts: 3, graceExpired: false },
      "retrying",
    ],
    [
      { state: "retrying", attempt: 3, maxAttempts: 3, graceExpired: false },
      "grace",
    ],
    [
      { state: "grace", attempt: 3, maxAttempts: 3, graceExpired: true },
      "suspended",
    ],
    [
      { state: "resolved", attempt: 9, maxAttempts: 3, graceExpired: true },
      "resolved",
    ],
  ])("advances dunning safely: %o", (input, expected) => {
    expect(
      nextDunningState(input as Parameters<typeof nextDunningState>[0]),
    ).toBe(expected);
  });

  test("bounds retries and returns a bilingual-safe error code", () => {
    expect(boundedRetry(99, 2, 5)).toBe(5);
    expect(boundedRetry("bad", 2, 5)).toBe(2);
    expect(safePaymentErrorCode("Payment.Provider-Error")).toBe(
      "payment_provider_error",
    );
    expect(safePaymentErrorCode("provider_timeout")).toBe("provider_timeout");
  });
});
