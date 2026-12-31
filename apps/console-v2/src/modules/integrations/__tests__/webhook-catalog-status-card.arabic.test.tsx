import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { WebhookCatalogStatusCard } from '@/modules/integrations/WebhookCatalogStatusCard';
import ar from '@/lib/seed-raw/i18n/areas/ar/integrations-webhook-catalog';
import en from '@/lib/seed-raw/i18n/areas/en/integrations-webhook-catalog';

if (!globalThis.localStorage) {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
    configurable: true,
  });
}

describe('WebhookCatalogStatusCard localization', () => {
  it('renders Arabic copy and RTL direction', async () => {
    renderWithProviders(<WebhookCatalogStatusCard circuitState="half_open" />, { locale: 'ar' });
    const card = await screen.findByTestId('webhook-catalog-status');
    expect(card).toHaveAttribute('dir', 'rtl');
    expect(screen.getByText(ar.integrationsWebhookCatalog.title)).toBeInTheDocument();
    expect(findUntranslated(card)).toEqual([]);
  });

  it('keeps the English contract available for the API-backed card', async () => {
    renderWithProviders(<WebhookCatalogStatusCard />, { locale: 'en' });
    expect(await screen.findByText(en.integrationsWebhookCatalog.eventSchemas)).toBeInTheDocument();
    expect(screen.getByTestId('webhook-catalog-status')).toHaveAttribute('dir', 'ltr');
  });
});
