// _mapping-words.ts: plain words for mapping types, targets and states.
import { useMemo } from 'react';
import { lookupRow } from '@/lib/api';
import { humanizeToken } from '@/lib/display-text';
import { useI18n } from '@/lib/i18n';

const K = 'integrationsMapping.words';

export function useMappingWords() {
  const { t, locale } = useI18n();
  return useMemo(() => {
    const fromLookup = (category: string, value: string) =>
      lookupRow(category, value)?.label || humanizeToken(value);
    return {
      type: (value: string) => t(`${K}.type.${value}`, fromLookup('mapping_type', value)),
      // Dots separate catalog keys, so a target such as shipments.create is stored with underscores.
      target: (value: string) => {
        if (!value) return t(`${K}.noTarget`);
        const label = fromLookup('mapping_target', value);
        return locale === 'en' ? label : t(`${K}.target.${value.replaceAll('.', '_')}`, label);
      },
      enabled: (value: boolean) => (value ? t(`${K}.enabled`) : t(`${K}.disabled`)),
      used: (value: boolean) => (value ? t(`${K}.inUse`) : t(`${K}.notUsed`)),
    };
  }, [locale, t]);
}
