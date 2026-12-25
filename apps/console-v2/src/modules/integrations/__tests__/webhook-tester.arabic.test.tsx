// webhook-tester.arabic.test.tsx: the webhook tester renders its own copy in Arabic; plugin, source and mapping names stay as data.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { WebhookTesterModule } from '@/modules/integrations/webhook-tester';
import * as apiMod from '@/lib/api';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/integrations-webhook-tester';
import arScreens from '@/lib/seed-raw/i18n/areas/ar/integrations-intake-screens';

const screens = arScreens.intakeScreens.webhookTest;

function lookup(catalog: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
}

describe('WebhookTesterModule in Arabic', () => {
  beforeEach(() => {
    window.history.pushState(null, '', '/integrations/webhook-tester');
  });

  it('renders the page copy in Arabic', async () => {
    renderWithProviders(<WebhookTesterModule />, { locale: 'ar', capabilities: ['all'] });

    const plugin = await screen.findByLabelText(ar.integrationsWebhookTester.webhookTesterModule.plugin);
    const names = [...plugin.querySelectorAll('option')].map((option) => option.textContent ?? '');
    const allowed = ['Webhook', 'cURL', 'JSON', 'UUID', 'HMAC', 'x-signature', 'POST', ...names];
    const payload = screen.getByLabelText<HTMLTextAreaElement>(ar.integrationsWebhookTester.webhookTesterModule.samplePayload);
    expect(findUntranslated(document.body, [...allowed, payload.value])).toEqual([]);

    fireEvent.click(screen.getByRole('tab', { name: screens.sendRealTest }));
    expect(screen.getByRole('tabpanel', { name: screens.sendRealTest })).toBeInTheDocument();
    expect(findUntranslated(document.body, [...allowed, payload.value])).toEqual([]);
  });

  it('shows the denied state in Arabic', async () => {
    renderWithProviders(<WebhookTesterModule />, { locale: 'ar', capabilities: [] });
    expect(await screen.findByText(ar.integrationsWebhookTester.webhookTesterModule.youDoNotHave)).toBeInTheDocument();
  });

  it('keeps the English copy and reads Arabic from the catalog', () => {
    expect(englishT('integrationsWebhookTester.webhookTesterModule.receiverRequest')).toBe('Receiver request');
    expect(englishT('integrationsWebhookTester.webhookTesterModule.stepCount.other')).toBe('({count} steps)');
    expect(englishT('integrationsWebhookTester.webhookTesterModule.unclassifiedFailure')).toBe('Unclassified failure');
    expect(lookup(ar, 'integrationsWebhookTester.webhookTesterModule.receiverRequest')).toBe('طلب المستقبِل');
    expect(lookup(ar, 'integrationsWebhookTester.webhookTesterModule.unclassifiedFailure')).toBe('فشل غير مصنّف');
  });

  it('renders unclassified trace failure in Arabic without guessing an HTTP status', async () => {
    const seedModeSpy = vi.spyOn(apiMod, 'isConsoleSeedModeEnabled').mockReturnValue(false);
    const backendSpy = vi.spyOn(apiMod, 'hasConsoleLiveBackend').mockReturnValue(true);
    const runSpy = vi.spyOn(apiMod, 'runPluginTest').mockResolvedValueOnce({
      ok: true,
      plugin_id: 'plg_ar_unclassified',
      duration_ms: 21,
      steps: [{ name: 'parse_payload', ok: false, ms: 0 }],
    } as never);
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource: string) => {
      if (resource === 'integration_plugins') {
        return {
          rows: [{ id: 'plg_ar_unclassified', name: 'Arabic test plugin', version: 'v1', vendor: 'MasarX' }],
          total: 1,
        };
      }
      if (resource === 'lookup_values') {
        return {
          rows: [{
            id: 'payload_default',
            value: 'default',
            is_default: true,
            metadata: { payload: { event: { type: 'shipment.created' } } },
          }],
          total: 1,
        };
      }
      return { rows: [], total: 0 };
    });
    const user = userEvent.setup();
    try {
      renderWithProviders(<WebhookTesterModule />, { locale: 'ar', capabilities: ['all'] });
      const runBtn = await screen.findByRole('button', {
        name: ar.integrationsWebhookTester.webhookTesterModule.runPluginCheck,
      });
      await user.click(runBtn);

      const labels = await screen.findAllByText(ar.integrationsWebhookTester.webhookTesterModule.unclassifiedFailure);
      expect(labels.length).toBeGreaterThanOrEqual(2);
      expect(findUntranslated(labels[0]!)).toEqual([]);
      expect(screen.queryByText(/HTTP 400/)).not.toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
      runSpy.mockRestore();
      backendSpy.mockRestore();
      seedModeSpy.mockRestore();
    }
  });
});
