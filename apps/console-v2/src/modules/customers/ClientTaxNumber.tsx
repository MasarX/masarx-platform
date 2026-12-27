// The client's VAT number. Invoices copy it on the day they are sent.
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useClientTaxNumber, useSaveClientTaxNumber, useTaxNumberHint } from '@/lib/invoice-tax-queries';

export function ClientTaxNumber({ clientId }: { clientId: string }) {
  const { t } = useI18n();
  const number = useClientTaxNumber(clientId);
  const save = useSaveClientTaxNumber(clientId);
  const hint = useTaxNumberHint(number.data);
  if (number.isError) return <StateView kind="error" onRetry={() => void number.refetch()} />;
  return (
    <div data-testid="client-tax-number">
      <KvGrid
        rows={[
          {
            key: 'tax_number',
            label: t('invoiceTax.vatNumber'),
            value: number.data ?? '',
            capability: CAP.CLIENTS_WRITE,
            editable: number.isSuccess,
          },
        ]}
        onEdit={async (_key, value) => {
          try {
            await save.mutateAsync(String(value ?? ''));
            pushToast(t('invoiceTax.saved'), 'good');
          } catch (error) {
            const invalid = error instanceof Error && error.message.includes('tax_number:invalid');
            pushToast(t(invalid ? 'invoiceTax.invalid' : 'invoiceTax.saveFailed'), 'danger');
          }
        }}
      />
      {hint ? (
        <p className="field__hint" role="note" style={{ padding: '0 14px' }}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}
