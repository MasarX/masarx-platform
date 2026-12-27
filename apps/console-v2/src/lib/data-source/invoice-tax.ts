// The client's VAT number, and an invoice as the document the client receives.
import { liveRpc, sleep, ui_get_resource_v1, ui_list_resource_complete } from '../data-source';

export interface InvoiceDocumentLine {
  description: string | null;
  quantity: number;
  unit_price: number;
  amount: number;
  currency: string;
}

export interface InvoiceDocument {
  id: string;
  invoice_number: string | null;
  status: string;
  currency: string;
  issuer_name: string | null;
  client_name: string | null;
  sender_name: string | null;
  /** Both numbers are the ones the invoice was issued with; a draft has none yet. */
  seller_tax_number: string | null;
  buyer_tax_number: string | null;
  subtotal: number | null;
  tax_total: number | null;
  total: number;
  period_start_at: string | null;
  period_end_at: string | null;
  issued_at: string | null;
  due_at: string | null;
  lines: InvoiceDocumentLine[];
}

const demoNumbers = new Map<string, string | null>();

export async function readClientTaxNumber(clientId: string): Promise<string | null> {
  const live = await liveRpc<{ tax_number?: string | null }>('client_tax_number_v1', {
    p_client_id: clientId,
  });
  if (live) {
    if (!live.data) throw new Error('client_tax_number_v1 returned nothing');
    return live.data.tax_number ?? null;
  }
  await sleep(40);
  return demoNumbers.get(clientId) ?? null;
}

/** An empty number removes it. Returns the stored number. */
export async function saveClientTaxNumber(clientId: string, taxNumber: string): Promise<string | null> {
  const live = await liveRpc<{ tax_number?: string | null }>('client_tax_number_save_v1', {
    p_args: { client_id: clientId, tax_number: taxNumber.trim() || null },
  });
  if (live) {
    if (!live.data) throw new Error('client_tax_number_save_v1 returned nothing');
    return live.data.tax_number ?? null;
  }
  await sleep(40);
  demoNumbers.set(clientId, taxNumber.trim() || null);
  return demoNumbers.get(clientId) ?? null;
}

export async function readInvoiceDocument(invoiceId: string): Promise<InvoiceDocument> {
  const live = await liveRpc<InvoiceDocument>('billing_invoice_document_v1', { p_invoice_id: invoiceId });
  if (live) {
    if (!live.data) throw new Error('billing_invoice_document_v1 returned nothing');
    return live.data;
  }
  const [invoice, lines] = await Promise.all([
    ui_get_resource_v1<Record<string, unknown>>('billing_invoices', invoiceId),
    ui_list_resource_complete<Record<string, unknown>>('billing_invoice_lines', {
      filter: { invoice_id: invoiceId },
    }),
  ]);
  if (!invoice) throw new Error('billing_invoice:not_found');
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
  const currency = String(invoice.currency ?? '');
  return {
    id: invoiceId,
    invoice_number: text(invoice.invoice_number),
    status: String(invoice.status),
    currency,
    issuer_name: 'MasarX Demo',
    client_name: text(invoice.client_label),
    sender_name: null,
    seller_tax_number: invoice.status === 'draft' ? null : '300000000000003',
    buyer_tax_number: null,
    subtotal: null,
    tax_total: null,
    total: Number(invoice.total ?? invoice.total_amount ?? 0),
    period_start_at: text(invoice.period_start_at ?? invoice.period_start),
    period_end_at: text(invoice.period_end_at ?? invoice.period_end),
    issued_at: text(invoice.issued_at ?? invoice.sent_at),
    due_at: text(invoice.due_at ?? invoice.due_date),
    lines: lines.rows.map((line) => ({
      description: text(line.description),
      quantity: Number(line.quantity ?? line.qty ?? 0),
      unit_price: Number(line.unit_price ?? 0),
      amount: Number(line.amount ?? line.line_total ?? 0),
      currency: String(line.currency ?? currency),
    })),
  };
}
