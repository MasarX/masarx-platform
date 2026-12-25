// _migration-words.ts: plain words for the codes the customer migration service returns.
import { useMemo } from 'react';
import { humanizeToken } from '@/lib/display-text';
import { useI18n } from '@/lib/i18n';

const K = 'integrationsCustomerMigration.guided';

/** An unknown code is spelled out, not hidden. */
export function useMigrationWords() {
  const { t } = useI18n();
  return useMemo(() => {
    const word = (family: string, value: string | null | undefined) =>
      value ? t(`${K}.${family}.${value}`, humanizeToken(value)) : '';
    return {
      status: (value: string | null | undefined) => word('statusWord', value),
      mode: (value: string | null | undefined) => word('modeWord', value),
      field: (value: string | null | undefined) => word('fieldWord', value),
      problem: (value: string | null | undefined) =>
        value ? word('problemWord', value) : t(`${K}.problemUnknown`),
    };
  }, [t]);
}
