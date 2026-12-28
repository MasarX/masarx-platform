import { sanitizeUiError } from "../../packages/ui/src/utils";
import { reportUiEvent, setUiReporter } from "../../packages/ui/src/reporting";

describe("sanitizeUiError", () => {
  test.each([
    ["Cookie: session=synthetic-first; sid=synthetic-second", "Cookie: [redacted]"],
    ["cookie: session=synthetic-first;sid=synthetic-second\r\nRetry: later", "cookie: [redacted]\r\nRetry: later"],
    ["Set-Cookie: session=synthetic-first; sid=synthetic-second; HttpOnly", "Set-Cookie: [redacted]"],
    ['{"Cookie":"session=synthetic-first; sid=synthetic-second","secret_ref":"vault-reference"}', '{"Cookie":[redacted],"secret_ref":"vault-reference"}'],
  ])("redacts complete cookie header values: %s", (input, expected) => {
    expect(sanitizeUiError(input)).toBe(expected);
  });

  test("redacts the complete JWT-shaped value", () => {
    const token = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
    expect(sanitizeUiError(`token=${token}`)).toBe("token=[redacted]");
  });

  test("redacts inline email addresses", () => {
    expect(sanitizeUiError("Invite failed for operator@example.test")).toBe(
      "Invite failed for [redacted]"
    );
  });

  test("reportUiEvent redacts PII meta keys while preserving IDs and boolean flags", () => {
    const reporter = jest.fn();
    setUiReporter(reporter);
    try {
      reportUiEvent({
        type: "ui.error",
        timestamp: "2026-01-01T00:00:00.000Z",
        message: "Failed for user@example.test",
        meta: {
          organization_id: "00000000-0000-4000-8000-000000000001",
          has_destination_address: true,
          service_health: "ok",
          email: "customer@example.test",
          phone: "+966500000000",
          recipient_name: "Secret Name",
          health_status: "diabetic",
          medical_notes: "insulin",
        },
      });
      expect(reporter).toHaveBeenCalledTimes(1);
      const emitted = reporter.mock.calls[0][0];
      expect(emitted.message).toBe("Failed for [redacted]");
      expect(emitted.meta).toEqual({
        organization_id: "00000000-0000-4000-8000-000000000001",
        has_destination_address: true,
        service_health: "ok",
        email: "[redacted]",
        phone: "[redacted]",
        recipient_name: "[redacted]",
        health_status: "[redacted]",
        medical_notes: "[redacted]",
      });
    } finally {
      setUiReporter(null);
    }
  });
});
