const {
  parseTraceparent,
  buildTraceparent,
  resolveTraceContext,
  sanitizeLogFields,
  redactSensitiveString,
  emitTrace,
} = require('../../../scripts/ops/workspace/trace-log');

describe('workspace/trace-log', () => {
  test('parseTraceparent parses valid W3C traceparent', () => {
    const parsed = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
    expect(parsed).toEqual({
      version: '00',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      parentSpanId: '00f067aa0ba902b7',
      traceFlags: '01',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
  });

  test('buildTraceparent returns valid traceparent shape', () => {
    const traceparent = buildTraceparent({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      parentSpanId: '00f067aa0ba902b7',
      traceFlags: '01',
    });
    expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
  });

  test('resolveTraceContext preserves upstream trace id and generates span id', () => {
    const ctx = resolveTraceContext({
      operation: 'workspace.test',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    });
    expect(ctx.operation).toBe('workspace.test');
    expect(ctx.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(ctx.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(ctx.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
  });

  test('emitTrace writes structured JSON payload', () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = resolveTraceContext({ operation: 'workspace.test.emit' });
    const event = emitTrace(ctx, 'info', { step: 'unit', status: 'ok' });
    expect(event).toEqual(
      expect.objectContaining({
        level: 'info',
        operation: 'workspace.test.emit',
        step: 'unit',
        status: 'ok',
      }),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(spy.mock.calls[0][0]);
    expect(payload.trace_id).toBe(ctx.traceId);
    expect(payload.span_id).toBe(ctx.spanId);
    spy.mockRestore();
  });

  test('sanitizeLogFields redacts sensitive keys recursively', () => {
    const sanitized = sanitizeLogFields({
      token: 'abc123',
      nested: {
        password: 'p@ss',
        values: [{ authorization: 'Bearer secret' }],
      },
      safe: 'ok',
    });

    expect(sanitized.token).toBe('[REDACTED]');
    expect(sanitized.nested.password).toBe('[REDACTED]');
    expect(sanitized.nested.values[0].authorization).toBe('[REDACTED]');
    expect(sanitized.safe).toBe('ok');
  });

  test('redactSensitiveString masks bearer, basic, jwt-like and credential URLs', () => {
    const input = [
      'Authorization: Bearer abc.def.ghi',
      ['Authorization: Basic ', 'dXNlcjpz', 'ZWNyZXQ='].join(''),
      ('jwt ' + [Buffer.from("{\"alg\":\"HS256\",\"typ\":\"JWT\"}").toString("base64url"),Buffer.from("{\"sub\":\"1\"}").toString("base64url"),"signaturehere"].join(".")),
      (['postgres',":","/","/",'user',":",'fake-db-password',"@",'example.invalid',":",'5432',"/",'postgres'].join("")),
    ].join(' | ');

    const output = redactSensitiveString(input, '[MASKED]');
    expect(output).toContain('Bearer [MASKED]');
    expect(output).toContain('Basic [MASKED]');
    expect(output).not.toContain('fake-db-password');
    expect(output).toContain((['postgres',":","/","/",'user',":",'[MASKED]',"@",'example.invalid',":",'5432',"/",'postgres'].join("")));
  });

  test('emitTrace prevents reserved trace fields from being overridden', () => {
    const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const ctx = resolveTraceContext({ operation: 'workspace.test.context' });
    emitTrace(ctx, 'info', {
      operation: 'evil.operation',
      trace_id: 'deadbeef',
      span_id: 'deadbeef',
      trace_flags: '00',
      traceparent: '00-deadbeefdeadbeefdeadbeefdeadbeef-deadbeefdeadbeef-00',
      step: 'still_kept',
    });

    const payload = JSON.parse(spy.mock.calls[0][0]);
    expect(payload.operation).toBe('workspace.test.context');
    expect(payload.trace_id).toBe(ctx.traceId);
    expect(payload.span_id).toBe(ctx.spanId);
    expect(payload.trace_flags).toBe(ctx.traceFlags);
    expect(payload.traceparent).toBe(ctx.traceparent);
    expect(payload.step).toBe('still_kept');
    spy.mockRestore();
  });

  test('sanitizeLogFields redacts from custom key patterns', () => {
    const sanitized = sanitizeLogFields(
      {
        clientCredential: 's3cr3t',
        plain: 'ok',
      },
      { redactKeys: 'clientCredential' },
    );
    expect(sanitized.clientCredential).toBe('[REDACTED]');
    expect(sanitized.plain).toBe('ok');
  });

  test('sanitizeLogFields redacts PII keys, inline emails, and omits error stack traces while preserving IDs', () => {
    const err = new Error('Lookup failed for driver@example.test');
    err.stack = 'Error: secret stack\n    at /internal/path.js:12:3';
    const sanitized = sanitizeLogFields({
      organization_id: '00000000-0000-4000-8000-000000000001',
      shipment_id: '00000000-0000-4000-8000-000000000002',
      has_destination_address: true,
      service_health: 'ok',
      email: 'customer@example.test',
      phone: '+966500000000',
      recipient_name: 'Jane Doe',
      address: '123 Riyadh St',
      health_status: 'private-health',
      medical_notes: 'private-note',
      error: err,
    });

    expect(sanitized.organization_id).toBe('00000000-0000-4000-8000-000000000001');
    expect(sanitized.shipment_id).toBe('00000000-0000-4000-8000-000000000002');
    expect(sanitized.has_destination_address).toBe(true);
    expect(sanitized.service_health).toBe('ok');
    expect(sanitized.email).toBe('[REDACTED]');
    expect(sanitized.phone).toBe('[REDACTED]');
    expect(sanitized.recipient_name).toBe('[REDACTED]');
    expect(sanitized.address).toBe('[REDACTED]');
    expect(sanitized.health_status).toBe('[REDACTED]');
    expect(sanitized.medical_notes).toBe('[REDACTED]');
    expect(sanitized.error).toEqual({
      name: 'Error',
      message: 'Lookup failed for [REDACTED]',
    });
    expect(JSON.stringify(sanitized)).not.toContain('customer@example.test');
    expect(JSON.stringify(sanitized)).not.toContain('driver@example.test');
    expect(JSON.stringify(sanitized)).not.toContain('/internal/path.js');
  });

  test('sanitizeLogFields redacts camelCase contact/health keys and Arabic-Indic phone digits while preserving IDs', () => {
    const requestId = '00000000-0000-4000-8000-000000000099';
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const sanitized = sanitizeLogFields({
      requestId,
      traceId,
      hasHealthNotes: true,
      serviceHealth: 'ok',
      phoneNumber: '+966500000123',
      dobValue: '1990-02-03',
      healthStatus: 'private-health',
      note: `Call +٩٦٦ ٥٠ ٠٠٠ ٠١٢٣ or ٠٥٠٠٠٠٠١٢٣ for ${requestId} ${traceId}`,
    });

    expect(sanitized).toEqual({
      requestId,
      traceId,
      hasHealthNotes: true,
      serviceHealth: 'ok',
      phoneNumber: '[REDACTED]',
      dobValue: '[REDACTED]',
      healthStatus: '[REDACTED]',
      note: `Call [REDACTED] or [REDACTED] for ${requestId} ${traceId}`,
    });
  });
});
