import { afterEach, describe, expect, it, vi } from 'vitest';
import * as api from './api';
import { reportError, reportEvent, startTelemetry, type TelemetryEvent } from './telemetry';
import { resolveRumRelease, sanitizeRumRoute } from '@masarx/ui/web-rum';

vi.mock('web-vitals', () => ({
  onCLS: vi.fn(),
  onFCP: vi.fn(),
  onINP: vi.fn(),
  onLCP: vi.fn(),
  onTTFB: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('console-v2 telemetry redaction', () => {
  it('normalizes RUM route dimensions without retaining identifiers or query strings', () => {
    const routes = '/shipments/[id]\n/routes/[id]/stops/[id]\n/insights/reporting';
    expect(
      sanitizeRumRoute(
        '/shipments/550e8400-e29b-41d4-a716-446655440627?search=customer@example.test',
        routes,
      ),
    ).toBe('/shipments/[id]');
    expect(sanitizeRumRoute('/routes/12345/stops/AbCdEfGhIjKlMnOpQrStUv', routes)).toBe(
      '/routes/[id]/stops/[id]',
    );
    expect(sanitizeRumRoute('/shipments/Al-7', routes)).toBe('/shipments/[id]');
    expect(sanitizeRumRoute('/shipments/a%40example.test', routes)).toBe('/shipments/[id]');
    expect(sanitizeRumRoute('/insights/reporting?phone=0500000000', routes)).toBe('/insights/reporting');
    expect(sanitizeRumRoute('/unknown/someone', routes)).toBe('/[unknown]');
    expect(resolveRumRelease('a'.repeat(40))).toBe('a'.repeat(12));
    expect(resolveRumRelease('customer@example.test')).toBe('unknown');
    expect(resolveRumRelease(' build-2026-12-30 ')).toBe('build-2026-12-30');
    expect(resolveRumRelease('customer release')).toBe('unknown');
  });
  it('reports the initial route template and build even after navigation', async () => {
    const { onCLS } = await import('web-vitals');
    vi.stubEnv('VITE_RUM_ROUTES', '/platform/records/[id]\n/insights/reporting');
    vi.stubEnv('VITE_RELEASE', 'b'.repeat(40));
    const log = vi.spyOn(api, 'ui_log_event_v1').mockResolvedValue({
      ok: true,
      app: 'console-v2',
      logged_at: '2026-01-01T00:00:00.000Z',
    });
    const original = window.location.href;
    try {
      window.history.replaceState({}, '', '/platform/records/short-id?name=private');
      startTelemetry();
      await vi.dynamicImportSettled();
      window.history.replaceState({}, '', '/insights/reporting');
      const [report] = vi.mocked(onCLS).mock.calls[0];
      report({
        name: 'CLS',
        value: 0.04,
        delta: 0.04,
        rating: 'good',
        id: 'm1',
        navigationType: 'navigate',
        navigationId: 1,
        entries: [],
      });
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'web_vital.cls',
          payload: expect.objectContaining({
            surface: 'console-v2',
            route: '/platform/records/[id]',
            release: 'b'.repeat(12),
            value: 0.04,
          }),
        }),
        'console-v2',
      );
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/short-id|private/);
    } finally {
      window.history.replaceState({}, '', original);
    }
  });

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
      service_health: 'ok',
      email: 'customer@example.test',
      phone: '+966500000000',
      recipient_name: 'Alice Secret',
      health_status: 'private-health',
      medical_notes: 'private-note',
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
        service_health: 'ok',
        email: '[redacted]',
        phone: '[redacted]',
        recipient_name: '[redacted]',
        health_status: '[redacted]',
        medical_notes: '[redacted]',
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
          phoneNumber: '+٩٦٦٥٠٠٠٠٠١٢٣',
          dobValue: '1993-07-08',
          healthStatus: 'private-health',
          note: 'اتصل على ٠٥٠٠٠٠٠١٢٣ trace 4bf92f3577b34da6a3ce929d0e0e4736',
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
            phoneNumber: '[redacted]',
            dobValue: '[redacted]',
            healthStatus: '[redacted]',
            note: 'اتصل على [redacted] trace 4bf92f3577b34da6a3ce929d0e0e4736',
            shipment_id: '00000000-0000-4000-8000-000000000009',
          },
        },
      },
      'console-v2',
    );
  });

  it('preserves snake_case RPC identifiers, 32-hex trace_ids, and UUIDs while redacting opaque tokens and secrets', () => {
    const logSpy = vi.spyOn(api, 'ui_log_event_v1').mockResolvedValue({
      ok: true,
      app: 'console-v2',
      logged_at: '2026-01-01T00:00:00.000Z',
    });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const inlineUuid = '550e8400-e29b-41d4-a716-446655440627';
    const syntheticJwt = [
      'eyJhbGciOiJIUzI1NiJ9',
      'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
      'Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56',
    ].join('.');
    const syntheticPrefixedKey = ['sk', 'live', 'Ab12Cd34Ef56Gh78Ij90Kl12Mn34Op56'].join('_');
    const syntheticOpaqueToken = ['Ab12Cd34', 'Ef56Gh78', 'Ij90Kl12', 'Mn34Op56', '=='].join('');
    const syntheticSha256Hex = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

    reportError(new Error('ui_create_manual_shipment_intake_v1 address amendment failed: geocode_failed'), {
      surface: 'operate.shipments.create',
      operation: 'manual_shipment_final_create',
      trace_id: traceId,
      note: `trace ${traceId} uuid ${inlineUuid} rpc ui_create_manual_shipment_intake_v1`,
      inline_auth_claim: `claim ${syntheticJwt}`,
      inline_prefixed: `key ${syntheticPrefixedKey}`,
      inline_opaque: `opaque ${syntheticOpaqueToken}`,
      inline_hex: `digest ${syntheticSha256Hex}`,
      inline_kv_hex: `secret=${traceId}`,
      inline_bearer_hex: `Bearer ${traceId}`,
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const [event] = logSpy.mock.calls[0] as [TelemetryEvent, string];
    expect(event.payload).toEqual({
      error_name: 'Error',
      message: 'ui_create_manual_shipment_intake_v1 address amendment failed: geocode_failed',
      surface: 'operate.shipments.create',
      operation: 'manual_shipment_final_create',
      trace_id: traceId,
      note: `trace ${traceId} uuid ${inlineUuid} rpc ui_create_manual_shipment_intake_v1`,
      inline_auth_claim: 'claim [redacted]',
      inline_prefixed: 'key [redacted]',
      inline_opaque: 'opaque [redacted]',
      inline_hex: 'digest [redacted]',
      inline_kv_hex: 'secret=[redacted]',
      inline_bearer_hex: 'Bearer [redacted]',
    });
  });
});
