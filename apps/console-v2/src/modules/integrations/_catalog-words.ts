// _catalog-words.ts: Arabic words for the codes the plugin catalog shows. English keeps the lookup label.
import { useCallback } from 'react';
import { useI18n } from '@/lib/i18n';

/** An unknown code keeps the label it came with. */
export function useCatalogWord() {
  const { t, locale } = useI18n();
  return useCallback(
    (value: string, label: string) =>
      locale === 'en'
        ? label
        : t(`integrationsCatalog.words.${value.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`, label),
    [locale, t],
  );
}
