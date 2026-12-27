// An invoice as the client receives it, to print or save as PDF.
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import type { InvoiceDocument } from '@/lib/data-source/invoice-tax';
import { fill, resolveIntlLocale, useI18n } from '@/lib/i18n';
import { useInvoiceDocument } from '@/lib/invoice-tax-queries';
import { formatDateTimeRange } from '@masarx/ui/pickup-operations-utils';

const DAY = { day: 'numeric', month: 'short', year: 'numeric' } as const;

export function InvoiceDocumentTab({ invoiceId, status }: { invoiceId: string; status: string }) {
  const { t } = useI18n();
  const invoice = useInvoiceDocument(invoiceId, status);
  if (invoice.isError) return <StateView kind="error" onRetry={() => void invoice.refetch()} />;
  if (!invoice.data) return <StateView kind="loading" />;
  return (
    <div data-testid="billing-invoice-document" style={{ display: 'grid', gap: 16 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
        <Button
          label={t('invoiceTax.print')}
          iconName="download"
          kind="ghost"
          onClick={() => window.print()}
        />
        {invoice.data.status === 'draft' ? (
          <span className="field__hint">{t('invoiceTax.draftNote')}</span>
        ) : null}
      </div>
      <InvoicePaper invoice={invoice.data} />
    </div>
  );
}

function Party({ title, name, taxNumber }: { title: string; name: string | null; taxNumber: string | null }) {
  const { t } = useI18n();
  return (
    <div>
      <div className="field__label">{title}</div>
      <strong>
        <bdi>{name ?? '—'}</bdi>
      </strong>
      {taxNumber ? (
        <div>
          {t('invoiceTax.vatNumber')}: <bdi>{taxNumber}</bdi>
        </div>
      ) : null}
    </div>
  );
}

function InvoicePaper({ invoice }: { invoice: InvoiceDocument }) {
  const { t, locale, fmtCurrency, fmtNumber, fmtDateTime } = useI18n();
  const money = (amount: number) => fmtCurrency(Number(amount), invoice.currency);
  // Due dates and periods are calendar days stored in UTC; the issue date is a moment.
  const days = (start: string | null, end?: string | null) =>
    formatDateTimeRange(start, end, resolveIntlLocale(locale), 'UTC', DAY);
  const dates = [
    invoice.issued_at ? fill(t('invoiceTax.issued'), { date: fmtDateTime(invoice.issued_at, DAY) }) : null,
    invoice.due_at ? fill(t('invoiceTax.due'), { date: days(invoice.due_at) ?? '—' }) : null,
    invoice.period_start_at
      ? fill(t('invoiceTax.period'), { period: days(invoice.period_start_at, invoice.period_end_at) ?? '—' })
      : null,
  ].filter(Boolean);
  // Zero tax may only mean that nobody entered it, so nothing is claimed about it.
  const taxed = Number(invoice.tax_total) > 0;
  return (
    <article className="saas-invoice" aria-label={invoice.invoice_number ?? t('invoiceTax.title')}>
      <h2>
        {t('invoiceTax.title')} <bdi>{invoice.invoice_number}</bdi>
      </h2>
      <div className="saas-invoice__parties">
        <Party
          title={t('invoiceTax.from')}
          name={invoice.issuer_name}
          taxNumber={invoice.seller_tax_number}
        />
        <Party title={t('invoiceTax.to')} name={invoice.client_name} taxNumber={invoice.buyer_tax_number} />
      </div>
      {dates.map((date) => (
        <p key={date} className="muted">
          {date}
        </p>
      ))}
      <table>
        <tbody>
          {invoice.lines.map((line, index) => (
            <tr key={index}>
              <th scope="row">
                <bdi>{line.description ?? '—'}</bdi>
                <div className="muted">
                  <bdi>
                    {fmtNumber(Number(line.quantity))} × {money(line.unit_price)}
                  </bdi>
                </div>
              </th>
              <td>{money(line.amount)}</td>
            </tr>
          ))}
          {taxed ? (
            <>
              <tr>
                <th scope="row">{t('invoiceTax.beforeVat')}</th>
                <td>{money(Number(invoice.subtotal))}</td>
              </tr>
              <tr>
                <th scope="row">{t('invoiceTax.vat')}</th>
                <td>{money(Number(invoice.tax_total))}</td>
              </tr>
            </>
          ) : null}
          <tr className="saas-invoice__total">
            <th scope="row">{t('invoiceTax.total')}</th>
            <td>{money(invoice.total)}</td>
          </tr>
        </tbody>
      </table>
    </article>
  );
}
