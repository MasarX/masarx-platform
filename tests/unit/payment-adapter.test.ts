import { createHmac } from "node:crypto";
import {
  boundedRetry,
  safePaymentErrorCode,
  verifyWebhookSignature,
} from "../../packages/billing/payment-adapter";

describe("payment adapter contracts", () => {
  test("accepts only the exact HMAC signature for the raw body", async () => {
    const body = '{"event_id":"evt-1"}';
    const secret = "synthetic-secret";
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    await expect(verifyWebhookSignature(body, signature, secret)).resolves.toBe(
      true,
    );
    await expect(
      verifyWebhookSignature(`${body} `, signature, secret),
    ).resolves.toBe(false);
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
