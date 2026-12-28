import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from './api';
import { reportError, reportEvent } from './telemetry';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('console-v2 telemetry redaction', () => {
  it('strips stack traces, redacts secrets and PII, and preserves ID-only fields and correlation_id', () => {
    const logSpy = vi.spyOn(api, 'ui_log_event_v1').mockResolvedValue({
      ok: true,
      app: 'console-v2',
      logged_at: '2026-01-01T00:00:00.000Z',
    });
    const correlationId = '550e8400-e29b-41d4-a716-446655440627';
    const error = Object.assign(new Error('Failed Bearer secret-token-123456 for user@example.test'), {
      correlation_id: correlationId,
    });
    error.stack = 'Error: stack\n    at secretFile.tsx:42:7';

    reportError(error, {
      context: 'ErrorBoundary',
      component_stack: '\n    in SecretComponent (at src/Secret.tsx:10)',
      organization_id: '00000000-0000-4000-8000-000000000001',
      has_destination_address: true,
      email: 'customer@example.test',
      phone: '+966500000000',
      recipient_name: 'Alice Secret',
      authorization: 'Bearer raw-secret-header',
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const [event, app] = logSpy.mock.calls[0];
    expect(app).toBe('console-v2');
    expect(event).toEqual({
      kind: 'ui.error',
      correlation_id: correlationId,
      payload: {
        error_name: 'Error',
        message: 'Failed Bearer [redacted] for [redacted]',
        context: 'ErrorBoundary',
        organization_id: '00000000-0000-4000-8000-000000000001',
        has_destination_address: true,
        email: '[redacted]',
        phone: '[redacted]',
        recipient_name: '[redacted]',
        authorization: '[redacted]',
      },
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('secret-token-123456');
    expect(serialized).not.toContain('user@example.test');
    expect(serialized).not.toContain('customer@example.test');
    expect(serialized).not.toContain('Alice Secret');
    expect(serialized).not.toContain('secretFile.tsx');
    expect(serialized).not.toContain('SecretComponent');
  });

  it('redacts nested secrets in reportEvent payloads', () => {
    const logSpy = vi.spyOn(api, 'ui_log_event_v1').mockResolvedValue({
      ok: true,
      app: 'console-v2',
      logged_at: '2026-01-01T00:00:00.000Z',
    });

    reportEvent({
      kind: 'ui.action',
      payload: {
        nested: {
          api_key: 'super-secret',
          customer_name: 'Hidden Person',
          shipment_id: '00000000-0000-4000-8000-000000000009',
        },
      },
    });

    expect(logSpy).toHaveBeenCalledWith(
      {
        kind: 'ui.action',
        payload: {
          nested: {
            api_key: '[redacted]',
            customer_name: '[redacted]',
            shipment_id: '00000000-0000-4000-8000-000000000009',
          },
        },
      },
      'console-v2',
    );
  });
});
