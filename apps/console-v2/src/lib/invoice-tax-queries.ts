import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/invoice-tax';
import { useI18n } from './i18n';
import { useResolveSettings } from './queries';

const numberKey = (clientId: string) => ['client_tax_number', clientId] as const;

export function useClientTaxNumber(clientId: string) {
  return useQuery({ queryKey: numberKey(clientId), queryFn: () => source.readClientTaxNumber(clientId) });
}

export function useSaveClientTaxNumber(clientId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (taxNumber: string) => source.saveClientTaxNumber(clientId, taxNumber),
    onSuccess: (stored) => client.setQueryData(numberKey(clientId), stored),
  });
}

/** `status` is part of the key, because an invoice gets its numbers when it is sent. */
export function useInvoiceDocument(invoiceId: string, status: string) {
  return useQuery({
    queryKey: ['billing_invoice_document', invoiceId, status],
    queryFn: () => source.readInvoiceDocument(invoiceId),
  });
}

/** What to check when a number does not have the usual form of the organization's country; null when it has. */
export function useTaxNumberHint(taxNumber: string | null | undefined): string | null {
  const { locale } = useI18n();
  const number = taxNumber?.trim() ?? '';
  const policy = useResolveSettings('tax_number_policy', undefined, { enabled: Boolean(number) }).data
    ?.value as
    { countries?: Record<string, { pattern?: string; hint?: Record<string, string> }> } | undefined;
  const country = useResolveSettings('tenant_phone_country_code', undefined, { enabled: Boolean(number) })
    .data?.value as { iso_code?: string } | undefined;
  const rule = policy?.countries?.[country?.iso_code ?? ''];
  if (!number || !rule?.pattern) return null;
  try {
    return new RegExp(rule.pattern).test(number) ? null : (rule.hint?.[locale] ?? null);
  } catch {
    return null;
  }
}
