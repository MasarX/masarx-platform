// mapping.arabic.test.tsx: the mapping studio renders its own copy in Arabic; plugin, source and mapping names stay as data.
import { beforeEach, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { MappingModule } from '@/modules/integrations/mapping';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/integrations-mapping';

function lookup(catalog: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
}

describe('MappingModule in Arabic', () => {
  beforeEach(() => {
    window.history.pushState(null, '', '/integrations/mapping');
  });

  it('renders the page copy in Arabic', async () => {
    renderWithProviders(<MappingModule />, { locale: 'ar', capabilities: ['all'] });

    const chip = await screen.findByText(ar.integrationsMapping.mappingModule.mappingProfiles);
    expect(findUntranslated(chip)).toEqual([]);
  });

  it('names types, targets, states and views in Arabic', async () => {
    renderWithProviders(<MappingModule />, { locale: 'ar', capabilities: ['all'] });

    const words = ar.integrationsMapping.words;
    await screen.findByText(words.target.shipments_create);
    const table = document.querySelector('.dt__table tbody') as HTMLElement;
    // The shared table names a row by its mapping code, which is data.
    expect(findUntranslated(table).filter((text) => !/ [\w.]+\.\w+$/.test(text))).toEqual([]);
    const views = screen.getByRole('group', { name: ar.integrationsMapping.drawer.views });
    expect(views).toHaveTextContent(words.type.webhook_inbound);
    expect(findUntranslated(views)).toEqual([]);
    expect(findUntranslated(screen.getByRole('heading', { level: 1 }))).toEqual([]);
  });

  it('shows the denied state in Arabic', async () => {
    renderWithProviders(<MappingModule />, { locale: 'ar', capabilities: [] });
    expect(await screen.findByText(ar.integrationsMapping.mappingModule.youDoNotHave)).toBeInTheDocument();
  });

  it('keeps the English copy and reads Arabic from the catalog', () => {
    expect(englishT('integrationsMapping.mappingModule.newMapping')).toBe('New mapping');
    expect(englishT('integrationsMapping.mappingModule.skippedLiveUsedMapping.one')).toBe('Skipped 1 live-used mapping; review each impact before disabling.');
    expect(lookup(ar, 'integrationsMapping.mappingModule.newMapping')).toBe('تحويل جديد');
  });
});
