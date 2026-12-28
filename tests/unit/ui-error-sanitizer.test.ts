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

  test("redacts Arabic-Indic phone digits and camelCase contact/health keys while preserving UUID, requestId, and trace IDs", () => {
    const requestId = "00000000-0000-4000-8000-000000000042";
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    expect(
      sanitizeUiError(`Failed for +٩٦٦ ٥٠ ٠٠٠ ٠١٢٣ / ٠٥٠٠٠٠٠١٢٣ (${requestId}, ${traceId})`)
    ).toBe(`Failed for [redacted] / [redacted] (${requestId}, ${traceId})`);
    expect(sanitizeUiError("00000000-0000-4000-0000-000000000000")).toBe("[redacted]");
    expect(sanitizeUiError("00000000000000000000000000000000")).toBe("[redacted]");

    const reporter = jest.fn();
    setUiReporter(reporter);
    try {
      reportUiEvent({
        type: "ui.error",
        timestamp: "2026-01-01T00:00:00.000Z",
        requestId,
        message: `Contact ٠٥٠٠٠٠٠١٢٣ trace ${traceId}`,
        meta: {
          requestId,
          traceId,
          hasHealthNotes: true,
          serviceHealth: "ok",
          phoneNumber: "+966500000123",
          dobValue: "1991-03-04",
          healthStatus: "private-health",
          medicalNotes: "private-note",
        },
      });
      expect(reporter).toHaveBeenCalledTimes(1);
      const emitted = reporter.mock.calls[0][0];
      expect(emitted.message).toBe(`Contact [redacted] trace ${traceId}`);
      expect(emitted.meta).toEqual({
        requestId,
        traceId,
        hasHealthNotes: true,
        serviceHealth: "ok",
        phoneNumber: "[redacted]",
        dobValue: "[redacted]",
        healthStatus: "[redacted]",
        medicalNotes: "[redacted]",
      });
    } finally {
      setUiReporter(null);
    }
  });
});
