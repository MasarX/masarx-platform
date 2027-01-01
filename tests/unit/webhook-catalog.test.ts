import {
  canSendWebhook,
  decideWebhookCircuit,
  normalizeWebhookCatalogSearch,
  webhookCircuitLabelKey,
} from '../../packages/api/src/webhook-catalog';

describe('webhook catalog circuit contract', () => {
  test('disables a destination at its configured failure threshold', () => {
    expect(decideWebhookCircuit({ state: 'closed', failureCount: 2, failureThreshold: 3 }, false)).toEqual({
      state: 'disabled', failureCount: 3, shouldSend: false, transitioned: true,
    });
  });

  test('a successful recovery probe closes the circuit and clears failures', () => {
    expect(decideWebhookCircuit({
      state: 'half_open', failureCount: 4, failureThreshold: 3,
      probeInFlightAt: 90_000, recoveryProbeAfterSeconds: 30, nowMs: 100_000,
    }, true)).toEqual({
      state: 'closed', failureCount: 0, shouldSend: true, transitioned: true,
    });
  });

  test('late success cannot re-enable a disabled circuit or stale recovery probe', () => {
    expect(decideWebhookCircuit({ state: 'disabled', failureCount: 4, failureThreshold: 3 }, true)).toEqual({
      state: 'disabled', failureCount: 4, shouldSend: false, transitioned: false,
    });
    expect(decideWebhookCircuit({
      state: 'half_open', failureCount: 4, failureThreshold: 3,
      probeInFlightAt: 1_000, recoveryProbeAfterSeconds: 30, nowMs: 100_000,
    }, true)).toEqual({
      state: 'disabled', failureCount: 4, shouldSend: false, transitioned: true,
    });
  });

  test('disabled destinations ignore late failures until a probe is claimed', () => {
    expect(decideWebhookCircuit({ state: 'disabled', failureCount: 4, failureThreshold: 3 }, false)).toEqual({
      state: 'disabled', failureCount: 4, shouldSend: false, transitioned: false,
    });
  });

  test('only a probe can send while half open, and its failure restarts cooldown', () => {
    expect(canSendWebhook('half_open', true)).toBe(false);
    expect(canSendWebhook('closed', false)).toBe(false);
    expect(decideWebhookCircuit({
      state: 'half_open', failureCount: 2, failureThreshold: 5,
      probeInFlightAt: 90_000, recoveryProbeAfterSeconds: 30, nowMs: 100_000,
    }, false)).toEqual({
      state: 'disabled', failureCount: 3, shouldSend: false, transitioned: true,
    });
  });

  test('healthy destinations remain sendable and labels are translation keys', () => {
    expect(canSendWebhook('closed', true)).toBe(true);
    expect(canSendWebhook('disabled', true)).toBe(false);
    expect(webhookCircuitLabelKey('half_open')).toBe('integrationsWebhookCatalog.circuit.half_open');
  });

  test('search input is bounded and whitespace-normalized', () => {
    expect(normalizeWebhookCatalogSearch('  shipment   status  ')).toBe('shipment status');
    expect(normalizeWebhookCatalogSearch('   ')).toBeNull();
    expect(normalizeWebhookCatalogSearch('x'.repeat(200))).toHaveLength(120);
  });
});
